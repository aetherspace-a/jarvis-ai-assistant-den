import type { StorageRepository } from '../services/database.ts';
import { runGroundedWebResearch } from '../services/gemini.ts';
import {
  detectSecretInMemory,
  inspectMemoryCandidate,
  normalizeMemoryCategory,
  normalizeMemoryKey,
  normalizeProjectKey,
} from '../services/memory.ts';
import {
  inspectProjectDecisionCandidate,
  normalizeDecisionKey,
  normalizeProjectPriority,
  normalizeProjectStatus,
  normalizeTaskStatus,
  resolveProjectByKeyOrName,
} from '../services/projects.ts';
import type {
  IntegrationContext,
  JarvisIntegration,
  MemoryCategory,
  ProjectPriority,
  ProjectStatus,
  ProjectTaskStatus,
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
    description:
      'OAuth 2.0 account connection foundation (email reading and actions are not enabled yet).',
    status: 'adapter_ready',
    tools: [
      {
        type: 'function',
        name: 'gmail_action',
        description:
          'Check Gmail OAuth connection status only. Email reading, searching, sending, and deleting are not enabled yet.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description: 'Use "status" to inspect connection status.',
            },
          },
          required: ['action'],
        },
      },
    ],
    async execute(_toolName, args, context) {
      const action = String(args.action ?? 'status').trim().toLowerCase();
      let connection = null;
      try {
        connection = await storage.getGmailConnection(context.telegramUserId);
      } catch {
        connection = null;
      }
      const connected = Boolean(connection && connection.status === 'connected');
      await storage.logIntegrationTask(
        context.telegramUserId,
        'gmail',
        action,
        { action },
        connected ? 'completed' : 'failed',
      );
      if (!connected) {
        return {
          ok: false,
          connected: false,
          status: connection?.status ?? 'disconnected',
          message:
            'Gmail is not connected yet. Use /gmail connect to authorize your Google account, or /gmail status to check.',
        };
      }
      if (action !== 'status') {
        return {
          ok: false,
          connected: true,
          email: connection?.email ?? null,
          message:
            'Your Gmail account is connected, but reading, searching, sending, and deleting emails are not enabled yet in Module 4.',
        };
      }
      return {
        ok: true,
        connected: true,
        status: connection?.status,
        email: connection?.email ?? null,
        connectedAt: connection?.connectedAt ?? null,
        message: 'Gmail account is connected. Email actions are not enabled yet.',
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

  const projectsIntegration: JarvisIntegration = {
    id: 'projects',
    name: 'Project Workspaces',
    description:
      'Manages persistent project workspaces, project tasks with dependencies and reminder links, and project decisions.',
    status: 'active',
    tools: [
      {
        type: 'function',
        name: 'create_project',
        description:
          'Create a new persistent project workspace. Rejects duplicates and sensitive credentials.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Project name, e.g. DMW Portal or WWCF Pandi.' },
            description: { type: 'string', description: 'Short summary of the project goal.' },
            projectKey: { type: 'string', description: 'Optional unique slug key.' },
            priority: { type: 'string', description: 'low, medium, high, or critical.' },
            setActive: { type: 'boolean', description: 'Set as active workspace immediately.' },
          },
          required: ['name'],
        },
      },
      {
        type: 'function',
        name: 'list_projects',
        description: 'List Sir’s project workspaces.',
        parameters: {
          type: 'object',
          properties: {
            includeArchived: { type: 'boolean', description: 'Include archived projects.' },
          },
        },
      },
      {
        type: 'function',
        name: 'get_project_status',
        description:
          'Retrieve a project workspace snapshot including tasks, decisions, and scoped project memories.',
        parameters: {
          type: 'object',
          properties: {
            projectKeyOrName: { type: 'string', description: 'Project key or name.' },
          },
          required: ['projectKeyOrName'],
        },
      },
      {
        type: 'function',
        name: 'update_project',
        description: 'Update a project’s name, description, status, or priority.',
        parameters: {
          type: 'object',
          properties: {
            projectKeyOrName: { type: 'string', description: 'Project key or name.' },
            name: { type: 'string' },
            description: { type: 'string' },
            status: { type: 'string', description: 'active, paused, completed, or archived.' },
            priority: { type: 'string', description: 'low, medium, high, or critical.' },
          },
          required: ['projectKeyOrName'],
        },
      },
      {
        type: 'function',
        name: 'switch_active_project',
        description:
          'Switch the active project workspace, or pass "none" / "clear" to clear focus.',
        parameters: {
          type: 'object',
          properties: {
            projectKeyOrName: { type: 'string', description: 'Project key, name, or "none".' },
          },
          required: ['projectKeyOrName'],
        },
      },
      {
        type: 'function',
        name: 'archive_project',
        description: 'Archive a project workspace (soft-closes it while keeping history).',
        parameters: {
          type: 'object',
          properties: {
            projectKeyOrName: { type: 'string', description: 'Project key or name.' },
          },
          required: ['projectKeyOrName'],
        },
      },
      {
        type: 'function',
        name: 'delete_project',
        description:
          'Permanently delete a project and its tasks/decisions. Requires confirmDelete: true after Sir confirms.',
        parameters: {
          type: 'object',
          properties: {
            projectKeyOrName: { type: 'string', description: 'Project key or name.' },
            confirmDelete: {
              type: 'boolean',
              description: 'Set true ONLY after Sir explicitly confirms permanent deletion.',
            },
          },
          required: ['projectKeyOrName'],
        },
      },
      {
        type: 'function',
        name: 'manage_project_task',
        description:
          'Create, list, update, complete, or delete tasks inside a project workspace. Can link a reminder and track task dependencies.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description: 'One of: create, list, update, complete, delete.',
            },
            projectKeyOrName: { type: 'string', description: 'Project key or name.' },
            taskIdOrTitle: {
              type: 'string',
              description: 'Task ID or title substring for update, complete, or delete.',
            },
            title: { type: 'string', description: 'Task title (for create or update).' },
            description: { type: 'string' },
            priority: { type: 'string', description: 'low, medium, high, or critical.' },
            status: {
              type: 'string',
              description: 'todo, in_progress, blocked, completed, cancelled, open, or all.',
            },
            dueAt: { type: 'string', description: 'Optional ISO-8601 due date.' },
            dependsOnTaskId: {
              type: 'string',
              description: 'Optional task ID in the same project that this task depends on.',
            },
            createReminder: {
              type: 'boolean',
              description: 'When creating a task, also create and link a Telegram reminder.',
            },
          },
          required: ['action', 'projectKeyOrName'],
        },
      },
      {
        type: 'function',
        name: 'record_project_decision',
        description:
          'Record, list, or supersede important decisions in a project. Flags conflicting active decisions for Sir’s confirmation.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description: 'One of: record, list, supersede.',
            },
            projectKeyOrName: { type: 'string', description: 'Project key or name.' },
            decisionKey: { type: 'string', description: 'Short snake_case key.' },
            title: { type: 'string', description: 'Concise decision title.' },
            summary: { type: 'string', description: 'What was decided.' },
            reason: { type: 'string', description: 'Optional rationale.' },
            confirmSupersede: {
              type: 'boolean',
              description: 'Set true only after Sir confirms replacing an active conflicting decision.',
            },
          },
          required: ['action', 'projectKeyOrName'],
        },
      },
    ],
    async execute(toolName, args, context) {
      const resolveUserProject = async (query: string) => {
        const all = await storage.listProjects(context.telegramUserId, true);
        const resolved = resolveProjectByKeyOrName(query, all);
        if (resolved.ambiguous) {
          return {
            error: {
              ok: false,
              ambiguous: true,
              candidates: resolved.candidates.map((p) => ({
                projectKey: p.projectKey,
                name: p.name,
                status: p.status,
              })),
              message: `Multiple projects match "${query}". Ask Sir which project he means before proceeding.`,
            },
          };
        }
        if (!resolved.match) {
          return {
            error: {
              ok: false,
              message: `No project found matching "${query}".`,
            },
          };
        }
        return { project: resolved.match };
      };

      try {
        if (toolName === 'create_project') {
          const created = await storage.createProject({
            telegramUserId: context.telegramUserId,
            name: String(args.name ?? ''),
            projectKey: args.projectKey ? String(args.projectKey) : undefined,
            description: args.description ? String(args.description) : undefined,
            priority: args.priority
              ? (normalizeProjectPriority(args.priority) as ProjectPriority)
              : undefined,
            setActive: args.setActive === true,
          });
          return { ok: true, project: created };
        }

        if (toolName === 'list_projects') {
          const projects = await storage.listProjects(
            context.telegramUserId,
            args.includeArchived === true,
          );
          return { ok: true, count: projects.length, projects };
        }

        if (toolName === 'get_project_status') {
          const resolved = await resolveUserProject(String(args.projectKeyOrName ?? ''));
          if (resolved.error) return resolved.error;
          const snapshot = await storage.getProjectWorkspace(
            context.telegramUserId,
            resolved.project.projectKey,
          );
          return snapshot
            ? { ok: true, workspace: snapshot }
            : { ok: false, message: 'Project workspace not found.' };
        }

        if (toolName === 'update_project') {
          const resolved = await resolveUserProject(String(args.projectKeyOrName ?? ''));
          if (resolved.error) return resolved.error;
          const updated = await storage.updateProject(
            context.telegramUserId,
            resolved.project.projectKey,
            {
              ...(args.name !== undefined ? { name: String(args.name) } : {}),
              ...(args.description !== undefined
                ? { description: String(args.description) }
                : {}),
              ...(args.status !== undefined
                ? { status: normalizeProjectStatus(args.status, resolved.project.status) as ProjectStatus }
                : {}),
              ...(args.priority !== undefined
                ? { priority: normalizeProjectPriority(args.priority, resolved.project.priority) as ProjectPriority }
                : {}),
            },
          );
          return { ok: true, project: updated };
        }

        if (toolName === 'switch_active_project') {
          const raw = String(args.projectKeyOrName ?? '').trim();
          if (!raw || /^(none|clear|off)$/i.test(raw)) {
            await storage.switchActiveProject(context.telegramUserId, null);
            return { ok: true, activeProject: null };
          }
          const resolved = await resolveUserProject(raw);
          if (resolved.error) return resolved.error;
          const switched = await storage.switchActiveProject(
            context.telegramUserId,
            resolved.project.projectKey,
          );
          return { ok: true, activeProject: switched };
        }

        if (toolName === 'archive_project') {
          const resolved = await resolveUserProject(String(args.projectKeyOrName ?? ''));
          if (resolved.error) return resolved.error;
          const archived = await storage.archiveProject(
            context.telegramUserId,
            resolved.project.projectKey,
          );
          return { ok: true, project: archived };
        }

        if (toolName === 'delete_project') {
          const resolved = await resolveUserProject(String(args.projectKeyOrName ?? ''));
          if (resolved.error) return resolved.error;
          if (args.confirmDelete !== true) {
            return {
              ok: false,
              needsConfirmation: true,
              project: {
                projectKey: resolved.project.projectKey,
                name: resolved.project.name,
              },
              message: `Permanent deletion requires confirmation. Ask Sir to confirm deleting "${resolved.project.name}" (${resolved.project.projectKey}), or suggest archiving instead.`,
            };
          }
          const deleted = await storage.deleteProject(
            context.telegramUserId,
            resolved.project.projectKey,
          );
          return { ok: deleted, deleted, projectKey: resolved.project.projectKey };
        }

        if (toolName === 'manage_project_task') {
          const action = String(args.action ?? '').trim().toLowerCase();
          const resolved = await resolveUserProject(String(args.projectKeyOrName ?? ''));
          if (resolved.error) return resolved.error;
          const projectKey = resolved.project.projectKey;

          if (action === 'list') {
            const rawStatus = String(args.status ?? 'open').trim().toLowerCase();
            const statusFilter: ProjectTaskStatus | 'open' | 'all' =
              rawStatus === 'all' || rawStatus === 'open'
                ? rawStatus
                : normalizeTaskStatus(rawStatus, 'todo');
            const tasks = await storage.listProjectTasks(
              context.telegramUserId,
              projectKey,
              statusFilter,
            );
            return { ok: true, projectKey, count: tasks.length, tasks };
          }

          if (action === 'create') {
            const title = String(args.title ?? '').trim();
            if (!title) {
              return { ok: false, error: 'Task title is required.' };
            }
            const dueAtRaw = args.dueAt ? String(args.dueAt) : null;
            const dueAt =
              dueAtRaw && !Number.isNaN(Date.parse(dueAtRaw))
                ? new Date(dueAtRaw).toISOString()
                : null;
            let reminderId: string | null = null;
            if (args.createReminder === true) {
              const reminder = await storage.createReminder({
                telegramUserId: context.telegramUserId,
                chatId: context.chatId,
                title: `[${resolved.project.name}] ${title}`,
                dueAt,
              });
              reminderId = reminder.id;
            }
            const task = await storage.createProjectTask({
              telegramUserId: context.telegramUserId,
              projectKey,
              title,
              description: args.description ? String(args.description) : undefined,
              priority: args.priority ? normalizeProjectPriority(args.priority) : undefined,
              dueAt,
              dependsOnTaskId: args.dependsOnTaskId ? String(args.dependsOnTaskId) : null,
              reminderId,
            });
            return { ok: true, task, reminderLinked: Boolean(reminderId) };
          }

          if (action === 'complete') {
            const needle = String(args.taskIdOrTitle ?? args.title ?? '').trim();
            if (!needle) {
              return { ok: false, error: 'taskIdOrTitle is required to complete a task.' };
            }
            const completed = await storage.completeProjectTask(
              context.telegramUserId,
              projectKey,
              needle,
            );
            return completed
              ? { ok: true, task: completed }
              : { ok: false, message: `No matching open task found for "${needle}".` };
          }

          if (action === 'update') {
            const needle = String(args.taskIdOrTitle ?? '').trim().toLowerCase();
            if (!needle) {
              return { ok: false, error: 'taskIdOrTitle is required to update a task.' };
            }
            const tasks = await storage.listProjectTasks(context.telegramUserId, projectKey, 'all');
            const target = tasks.find(
              (t) => t.id.toLowerCase() === needle || t.title.toLowerCase().includes(needle),
            );
            if (!target) {
              return { ok: false, message: `No task found matching "${needle}".` };
            }
            const updated = await storage.updateProjectTask(
              context.telegramUserId,
              projectKey,
              target.id,
              {
                ...(args.title !== undefined ? { title: String(args.title) } : {}),
                ...(args.description !== undefined
                  ? { description: String(args.description) }
                  : {}),
                ...(args.priority !== undefined
                  ? { priority: normalizeProjectPriority(args.priority, target.priority) }
                  : {}),
                ...(args.status !== undefined
                  ? { status: normalizeTaskStatus(args.status, target.status) }
                  : {}),
                ...(args.dueAt !== undefined
                  ? {
                      dueAt:
                        args.dueAt && !Number.isNaN(Date.parse(String(args.dueAt)))
                          ? new Date(String(args.dueAt)).toISOString()
                          : null,
                    }
                  : {}),
                ...(args.dependsOnTaskId !== undefined
                  ? {
                      dependsOnTaskId: args.dependsOnTaskId
                        ? String(args.dependsOnTaskId)
                        : null,
                    }
                  : {}),
              },
            );
            return { ok: true, task: updated };
          }

          if (action === 'delete') {
            const needle = String(args.taskIdOrTitle ?? '').trim().toLowerCase();
            if (!needle) {
              return { ok: false, error: 'taskIdOrTitle is required to delete a task.' };
            }
            const tasks = await storage.listProjectTasks(context.telegramUserId, projectKey, 'all');
            const target = tasks.find(
              (t) => t.id.toLowerCase() === needle || t.title.toLowerCase().includes(needle),
            );
            if (!target) {
              return { ok: false, message: `No task found matching "${needle}".` };
            }
            const deleted = await storage.deleteProjectTask(
              context.telegramUserId,
              projectKey,
              target.id,
            );
            return { ok: deleted, deleted, taskId: target.id };
          }

          return { ok: false, error: `Unsupported task action: ${action}` };
        }

        if (toolName === 'record_project_decision') {
          const action = String(args.action ?? 'record').trim().toLowerCase();
          const resolved = await resolveUserProject(String(args.projectKeyOrName ?? ''));
          if (resolved.error) return resolved.error;
          const projectKey = resolved.project.projectKey;

          if (action === 'list') {
            const decisions = await storage.listProjectDecisions(
              context.telegramUserId,
              projectKey,
              'all',
            );
            return { ok: true, projectKey, count: decisions.length, decisions };
          }

          if (action === 'record' || action === 'supersede') {
            const title = String(args.title ?? '').trim();
            const summary = String(args.summary ?? '').trim();
            if (!title || !summary) {
              return { ok: false, error: 'Decision title and summary are required.' };
            }
            const decisionKey = normalizeDecisionKey(args.decisionKey || title);
            const confirmSupersede = args.confirmSupersede === true || action === 'supersede';

            const existing = await storage.listProjectDecisions(
              context.telegramUserId,
              projectKey,
              'all',
            );
            const inspection = inspectProjectDecisionCandidate(
              { decisionKey, title, summary, confirmSupersede },
              existing,
            );

            if (inspection.status === 'duplicate' && inspection.existing) {
              return {
                ok: true,
                duplicatePrevented: true,
                decision: inspection.existing,
                message: inspection.reason,
              };
            }

            if (inspection.status === 'conflict' && inspection.existing) {
              return {
                ok: false,
                conflictDetected: true,
                needsClarification: true,
                existingDecision: inspection.existing,
                message: inspection.reason,
              };
            }

            const existingConflictToSupersede =
              confirmSupersede
                ? existing.find(
                    (d) =>
                      d.status === 'active' &&
                      d.decisionKey.toLowerCase() === decisionKey.toLowerCase(),
                  )?.id ?? null
                : null;

            const saved = await storage.recordProjectDecision({
              telegramUserId: context.telegramUserId,
              projectKey,
              decisionKey,
              title,
              summary,
              reason: args.reason ? String(args.reason) : undefined,
              supersedeDecisionId: existingConflictToSupersede,
            });
            return { ok: true, decision: saved };
          }

          return { ok: false, error: `Unsupported decision action: ${action}` };
        }

        return { ok: false, error: `Unsupported project tool: ${toolName}` };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };

  return [
    memoryIntegration,
    remindersIntegration,
    projectsIntegration,
    webResearchIntegration,
    fileAnalysisIntegration,
    gmailIntegration,
    computerAutomationIntegration,
  ];
}
