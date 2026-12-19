import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../config.ts';
import type {
  ConversationMessage,
  GmailConnectionRecord,
  GmailConnectionStatus,
  GmailOAuthStateRecord,
  InputModality,
  JarvisUser,
  MemoryCategory,
  MessageRole,
  ProjectDecision,
  ProjectDecisionStatus,
  ProjectPriority,
  ProjectRecord,
  ProjectStatus,
  ProjectTask,
  ProjectTaskStatus,
  ProjectWorkspaceSnapshot,
  ReminderRecord,
  TtsVoiceName,
  UserMemory,
  VoiceMode,
} from '../types.ts';
import { log } from '../utils/logger.ts';
import {
  detectSecretInMemory,
  normalizeMemoryCategory,
  normalizeMemoryKey,
  normalizeProjectKey,
  searchUserMemories,
} from './memory.ts';
import {
  assertNoSecretsInText,
  checkDuplicateProject,
  deriveProjectKeyFromName,
  detectTaskDependencyCycle,
  normalizeComparableName,
  normalizeDecisionKey,
  normalizeDecisionStatus,
  normalizeProjectPriority,
  normalizeProjectStatus,
  normalizeTaskStatus,
  resolveProjectByKeyOrName,
} from './projects.ts';

export interface UpsertUserInput {
  telegramUserId: number;
  username?: string;
  firstName?: string;
}

export interface AddMessageInput {
  telegramUserId: number;
  chatId: number;
  role: MessageRole;
  inputType: InputModality;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface UpsertMemoryInput {
  telegramUserId: number;
  category: MemoryCategory;
  memoryKey: string;
  projectKey?: string | null;
  content: string;
  importance?: number;
}

export interface MemoryListOptions {
  limit?: number;
  category?: MemoryCategory;
  projectKey?: string | null;
}

export interface CreateReminderInput {
  telegramUserId: number;
  chatId: number;
  title: string;
  dueAt?: string | null;
}

export interface CreateProjectInput {
  telegramUserId: number;
  name: string;
  projectKey?: string;
  description?: string;
  status?: ProjectStatus;
  priority?: ProjectPriority;
  setActive?: boolean;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  status?: ProjectStatus;
  priority?: ProjectPriority;
}

export interface CreateProjectTaskInput {
  telegramUserId: number;
  projectKey: string;
  title: string;
  description?: string;
  priority?: ProjectPriority;
  status?: ProjectTaskStatus;
  dueAt?: string | null;
  dependsOnTaskId?: string | null;
  reminderId?: string | null;
}

export interface UpdateProjectTaskInput {
  title?: string;
  description?: string;
  priority?: ProjectPriority;
  status?: ProjectTaskStatus;
  dueAt?: string | null;
  dependsOnTaskId?: string | null;
  reminderId?: string | null;
}

export interface RecordProjectDecisionInput {
  telegramUserId: number;
  projectKey: string;
  decisionKey?: string;
  title: string;
  summary: string;
  reason?: string;
  decidedAt?: string;
  supersedeDecisionId?: string | null;
}

export interface CreateGmailOAuthStateInput {
  stateHash: string;
  telegramUserId: number;
  chatId: number;
  encryptedCodeVerifier: string;
  redirectUri: string;
  expiresAt: string;
}

export interface UpsertGmailConnectionInput {
  telegramUserId: number;
  googleSub?: string | null;
  email: string;
  displayName?: string | null;
  scopes: string[];
  encryptedRefreshToken: string;
  tokenKeyVersion: number;
  status: GmailConnectionStatus;
  lastRefreshedAt?: string | null;
  lastError?: string | null;
}

export interface StorageRepository {
  readonly mode: 'supabase' | 'memory-fallback';
  upsertUser(input: UpsertUserInput, defaultVoice: TtsVoiceName): Promise<JarvisUser>;
  updateUserVoiceMode(telegramUserId: number, voiceMode: VoiceMode): Promise<JarvisUser | null>;
  addMessage(input: AddMessageInput): Promise<ConversationMessage>;
  getRecentMessages(telegramUserId: number, limit: number): Promise<ConversationMessage[]>;
  clearConversationHistory(telegramUserId: number): Promise<number>;
  upsertMemory(input: UpsertMemoryInput): Promise<UserMemory>;
  getMemory(telegramUserId: number, memoryKey: string): Promise<UserMemory | null>;
  listMemories(
    telegramUserId: number,
    limitOrOptions?: number | MemoryListOptions,
  ): Promise<UserMemory[]>;
  searchMemories(
    telegramUserId: number,
    query: string,
    options?: MemoryListOptions,
  ): Promise<UserMemory[]>;
  deleteMemory(telegramUserId: number, memoryKey: string): Promise<boolean>;
  createReminder(input: CreateReminderInput): Promise<ReminderRecord>;
  listReminders(telegramUserId: number, status?: 'pending' | 'completed' | 'all'): Promise<ReminderRecord[]>;
  completeReminder(telegramUserId: number, titleOrId: string): Promise<ReminderRecord | null>;
  createProject(input: CreateProjectInput): Promise<ProjectRecord>;
  getProject(telegramUserId: number, projectKeyOrName: string): Promise<ProjectRecord | null>;
  listProjects(telegramUserId: number, includeArchived?: boolean): Promise<ProjectRecord[]>;
  updateProject(
    telegramUserId: number,
    projectKey: string,
    input: UpdateProjectInput,
  ): Promise<ProjectRecord | null>;
  switchActiveProject(
    telegramUserId: number,
    projectKeyOrNull: string | null,
  ): Promise<ProjectRecord | null>;
  archiveProject(telegramUserId: number, projectKey: string): Promise<ProjectRecord | null>;
  deleteProject(telegramUserId: number, projectKey: string): Promise<boolean>;
  getProjectWorkspace(
    telegramUserId: number,
    projectKey: string,
  ): Promise<ProjectWorkspaceSnapshot | null>;
  createProjectTask(input: CreateProjectTaskInput): Promise<ProjectTask>;
  listProjectTasks(
    telegramUserId: number,
    projectKey: string,
    status?: ProjectTaskStatus | 'open' | 'all',
  ): Promise<ProjectTask[]>;
  updateProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskId: string,
    input: UpdateProjectTaskInput,
  ): Promise<ProjectTask | null>;
  completeProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskIdOrTitle: string,
  ): Promise<ProjectTask | null>;
  deleteProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskId: string,
  ): Promise<boolean>;
  recordProjectDecision(input: RecordProjectDecisionInput): Promise<ProjectDecision>;
  listProjectDecisions(
    telegramUserId: number,
    projectKey: string,
    status?: ProjectDecisionStatus | 'all',
  ): Promise<ProjectDecision[]>;
  updateProjectDecisionStatus(
    telegramUserId: number,
    projectKey: string,
    decisionIdOrKey: string,
    status: ProjectDecisionStatus,
  ): Promise<ProjectDecision | null>;
  createGmailOAuthState(input: CreateGmailOAuthStateInput): Promise<GmailOAuthStateRecord>;
  consumeGmailOAuthState(
    stateHash: string,
    nowIso?: string,
  ): Promise<GmailOAuthStateRecord | null>;
  deleteGmailOAuthStatesForUser(telegramUserId: number): Promise<number>;
  upsertGmailConnection(input: UpsertGmailConnectionInput): Promise<GmailConnectionRecord>;
  getGmailConnection(telegramUserId: number): Promise<GmailConnectionRecord | null>;
  updateGmailConnectionStatus(
    telegramUserId: number,
    status: GmailConnectionStatus,
    lastError?: string | null,
  ): Promise<GmailConnectionRecord | null>;
  deleteGmailConnection(telegramUserId: number): Promise<boolean>;
  logIntegrationTask(
    telegramUserId: number,
    integrationName: string,
    action: string,
    payload: Record<string, unknown>,
    status: 'queued' | 'completed' | 'failed',
    result?: Record<string, unknown>,
  ): Promise<void>;
}

function assertValidTelegramUserId(telegramUserId: number, operation: string): void {
  if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) {
    throw new Error(`Invalid telegramUserId for ${operation}.`);
  }
}

function validateAndNormalizeMemoryInput(input: UpsertMemoryInput): {
  category: MemoryCategory;
  memoryKey: string;
  projectKey: string | null;
  content: string;
  importance: number;
} {
  assertValidTelegramUserId(input.telegramUserId, 'memory_upsert');
  const memoryKey = normalizeMemoryKey(input.memoryKey);
  const category = normalizeMemoryCategory(input.category);
  const projectKey = normalizeProjectKey(input.projectKey);
  const content = String(input.content ?? '').trim().slice(0, 1000);
  if (!content) {
    throw new Error('Memory content cannot be empty.');
  }
  const secretCheck = detectSecretInMemory(memoryKey, content);
  if (secretCheck.hasSecret) {
    throw new Error(secretCheck.reason ?? 'Sensitive credentials cannot be stored in memory.');
  }
  const rawImportance = Number(input.importance ?? 3);
  const importance = Number.isFinite(rawImportance)
    ? Math.min(5, Math.max(1, Math.round(rawImportance)))
    : 3;
  return { category, memoryKey, projectKey, content, importance };
}

class InMemoryStorageRepository implements StorageRepository {
  readonly mode = 'memory-fallback' as const;
  private readonly users = new Map<number, JarvisUser>();
  private readonly messages: ConversationMessage[] = [];
  private readonly memories = new Map<string, UserMemory>();
  private readonly reminders: ReminderRecord[] = [];
  private readonly projects = new Map<string, ProjectRecord>();
  private readonly projectTasks: ProjectTask[] = [];
  private readonly projectDecisions: ProjectDecision[] = [];
  private readonly gmailOAuthStates = new Map<string, GmailOAuthStateRecord>();
  private readonly gmailConnections = new Map<number, GmailConnectionRecord>();

  async upsertUser(input: UpsertUserInput, defaultVoice: TtsVoiceName): Promise<JarvisUser> {
    const now = new Date().toISOString();
    const existing = this.users.get(input.telegramUserId);
    if (existing) {
      const updated: JarvisUser = {
        ...existing,
        username: input.username ?? existing.username,
        firstName: input.firstName ?? existing.firstName,
        updatedAt: now,
      };
      this.users.set(input.telegramUserId, updated);
      return updated;
    }

    const created: JarvisUser = {
      telegramUserId: input.telegramUserId,
      username: input.username ?? null,
      firstName: input.firstName ?? null,
      voiceMode: 'auto',
      preferredVoice: defaultVoice,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(input.telegramUserId, created);
    return created;
  }

  async updateUserVoiceMode(
    telegramUserId: number,
    voiceMode: VoiceMode,
  ): Promise<JarvisUser | null> {
    const existing = this.users.get(telegramUserId);
    if (!existing) {
      return null;
    }
    const updated: JarvisUser = {
      ...existing,
      voiceMode,
      updatedAt: new Date().toISOString(),
    };
    this.users.set(telegramUserId, updated);
    return updated;
  }

  async addMessage(input: AddMessageInput): Promise<ConversationMessage> {
    const msg: ConversationMessage = {
      id: crypto.randomUUID(),
      telegramUserId: input.telegramUserId,
      chatId: input.chatId,
      role: input.role,
      inputType: input.inputType,
      content: input.content,
      metadata: input.metadata ?? {},
      createdAt: new Date().toISOString(),
    };
    this.messages.push(msg);
    if (this.messages.length > 500) {
      this.messages.splice(0, this.messages.length - 500);
    }
    return msg;
  }

  async getRecentMessages(
    telegramUserId: number,
    limit: number,
  ): Promise<ConversationMessage[]> {
    return this.messages
      .filter((m) => m.telegramUserId === telegramUserId)
      .slice(-Math.max(1, limit));
  }

  async clearConversationHistory(telegramUserId: number): Promise<number> {
    let removed = 0;
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      if (this.messages[i].telegramUserId === telegramUserId) {
        this.messages.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  async upsertMemory(input: UpsertMemoryInput): Promise<UserMemory> {
    const clean = validateAndNormalizeMemoryInput(input);
    const compositeKey = `${input.telegramUserId}:${clean.memoryKey}`;
    const existing = this.memories.get(compositeKey);
    const now = new Date().toISOString();
    const record: UserMemory = {
      id: existing?.id ?? crypto.randomUUID(),
      telegramUserId: input.telegramUserId,
      category: clean.category,
      memoryKey: clean.memoryKey,
      projectKey: clean.projectKey,
      content: clean.content,
      importance: clean.importance,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.memories.set(compositeKey, record);
    return record;
  }

  async getMemory(telegramUserId: number, memoryKey: string): Promise<UserMemory | null> {
    assertValidTelegramUserId(telegramUserId, 'memory_get');
    const cleanKey = normalizeMemoryKey(memoryKey);
    return this.memories.get(`${telegramUserId}:${cleanKey}`) ?? null;
  }

  async listMemories(
    telegramUserId: number,
    limitOrOptions: number | MemoryListOptions = 25,
  ): Promise<UserMemory[]> {
    assertValidTelegramUserId(telegramUserId, 'memory_list');
    const opts: MemoryListOptions =
      typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions;
    const limit = Math.max(1, opts.limit ?? 25);
    const projectFilter = normalizeProjectKey(opts.projectKey);

    return Array.from(this.memories.values())
      .filter((m) => m.telegramUserId === telegramUserId)
      .filter((m) => !opts.category || m.category === opts.category)
      .filter((m) => !projectFilter || m.projectKey === projectFilter)
      .sort((a, b) => b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  async searchMemories(
    telegramUserId: number,
    query: string,
    options: MemoryListOptions = {},
  ): Promise<UserMemory[]> {
    const all = await this.listMemories(telegramUserId, {
      limit: 100,
      category: options.category,
      projectKey: options.projectKey,
    });
    return searchUserMemories(all, query, options.limit ?? 15);
  }

  async deleteMemory(telegramUserId: number, memoryKey: string): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'memory_delete');
    const compositeKey = `${telegramUserId}:${normalizeMemoryKey(memoryKey)}`;
    return this.memories.delete(compositeKey);
  }

  async createReminder(input: CreateReminderInput): Promise<ReminderRecord> {
    const record: ReminderRecord = {
      id: crypto.randomUUID(),
      telegramUserId: input.telegramUserId,
      chatId: input.chatId,
      title: input.title,
      dueAt: input.dueAt ?? null,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.reminders.push(record);
    return record;
  }

  async listReminders(
    telegramUserId: number,
    status: 'pending' | 'completed' | 'all' = 'pending',
  ): Promise<ReminderRecord[]> {
    return this.reminders
      .filter((r) => r.telegramUserId === telegramUserId)
      .filter((r) => status === 'all' || r.status === status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async completeReminder(
    telegramUserId: number,
    titleOrId: string,
  ): Promise<ReminderRecord | null> {
    const needle = titleOrId.trim().toLowerCase();
    const match = this.reminders.find(
      (r) =>
        r.telegramUserId === telegramUserId &&
        r.status === 'pending' &&
        (r.id.toLowerCase() === needle || r.title.toLowerCase().includes(needle)),
    );
    if (!match) {
      return null;
    }
    match.status = 'completed';
    return match;
  }

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    assertValidTelegramUserId(input.telegramUserId, 'project_create');
    const name = String(input.name ?? '').trim().slice(0, 120);
    if (!name) {
      throw new Error('Project name cannot be empty.');
    }
    const description = String(input.description ?? '').trim().slice(0, 1000);
    const projectKey = deriveProjectKeyFromName(name, input.projectKey);
    assertNoSecretsInText('project name', projectKey, name);
    assertNoSecretsInText('project description', projectKey, description);

    const existing = await this.listProjects(input.telegramUserId, true);
    const dup = checkDuplicateProject({ projectKey, name }, existing);
    if (dup.isDuplicate) {
      throw new Error(dup.reason ?? 'Duplicate project already exists.');
    }

    const now = new Date().toISOString();
    const shouldActivate = input.setActive === true;
    if (shouldActivate) {
      for (const proj of this.projects.values()) {
        if (proj.telegramUserId === input.telegramUserId && proj.isActive) {
          proj.isActive = false;
        }
      }
    }

    const record: ProjectRecord = {
      id: crypto.randomUUID(),
      telegramUserId: input.telegramUserId,
      projectKey,
      name,
      description,
      status: normalizeProjectStatus(input.status, 'active'),
      priority: normalizeProjectPriority(input.priority, 'medium'),
      isActive: shouldActivate,
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(`${input.telegramUserId}:${projectKey}`, record);
    return { ...record };
  }

  async getProject(
    telegramUserId: number,
    projectKeyOrName: string,
  ): Promise<ProjectRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'project_get');
    const all = await this.listProjects(telegramUserId, true);
    const resolved = resolveProjectByKeyOrName(projectKeyOrName, all);
    return resolved.match ? { ...resolved.match } : null;
  }

  async listProjects(
    telegramUserId: number,
    includeArchived: boolean = false,
  ): Promise<ProjectRecord[]> {
    assertValidTelegramUserId(telegramUserId, 'project_list');
    return Array.from(this.projects.values())
      .filter((p) => p.telegramUserId === telegramUserId)
      .filter((p) => includeArchived || p.status !== 'archived')
      .sort(
        (a, b) =>
          Number(b.isActive) - Number(a.isActive) ||
          b.updatedAt.localeCompare(a.updatedAt),
      )
      .map((p) => ({ ...p }));
  }

  async updateProject(
    telegramUserId: number,
    projectKey: string,
    input: UpdateProjectInput,
  ): Promise<ProjectRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'project_update');
    const cleanKey = normalizeProjectKey(projectKey);
    if (!cleanKey) return null;
    const mapKey = `${telegramUserId}:${cleanKey}`;
    const existing = this.projects.get(mapKey);
    if (!existing) return null;

    const nextName =
      input.name !== undefined ? String(input.name).trim().slice(0, 120) : existing.name;
    if (!nextName) {
      throw new Error('Project name cannot be empty.');
    }
    const nextDescription =
      input.description !== undefined
        ? String(input.description).trim().slice(0, 1000)
        : existing.description;

    assertNoSecretsInText('project name', cleanKey, nextName);
    assertNoSecretsInText('project description', cleanKey, nextDescription);

    if (normalizeComparableName(nextName) !== normalizeComparableName(existing.name)) {
      const others = Array.from(this.projects.values()).filter(
        (p) => p.telegramUserId === telegramUserId && p.projectKey !== cleanKey,
      );
      const conflict = others.find(
        (p) => normalizeComparableName(p.name) === normalizeComparableName(nextName),
      );
      if (conflict) {
        throw new Error(
          `A project named "${conflict.name}" already exists (key: "${conflict.projectKey}").`,
        );
      }
    }

    const nextStatus =
      input.status !== undefined
        ? normalizeProjectStatus(input.status, existing.status)
        : existing.status;

    const updated: ProjectRecord = {
      ...existing,
      name: nextName,
      description: nextDescription,
      status: nextStatus,
      priority:
        input.priority !== undefined
          ? normalizeProjectPriority(input.priority, existing.priority)
          : existing.priority,
      isActive: nextStatus === 'archived' ? false : existing.isActive,
      updatedAt: new Date().toISOString(),
    };
    this.projects.set(mapKey, updated);
    return { ...updated };
  }

  async switchActiveProject(
    telegramUserId: number,
    projectKeyOrNull: string | null,
  ): Promise<ProjectRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'project_switch');
    if (projectKeyOrNull === null) {
      for (const proj of this.projects.values()) {
        if (proj.telegramUserId === telegramUserId && proj.isActive) {
          proj.isActive = false;
          proj.updatedAt = new Date().toISOString();
        }
      }
      return null;
    }

    const target = await this.getProject(telegramUserId, projectKeyOrNull);
    if (!target) return null;
    if (target.status === 'archived') {
      throw new Error(`Project "${target.name}" is archived. Unarchive it before switching.`);
    }

    const now = new Date().toISOString();
    for (const proj of this.projects.values()) {
      if (proj.telegramUserId === telegramUserId) {
        const shouldBeActive = proj.projectKey === target.projectKey;
        if (proj.isActive !== shouldBeActive) {
          proj.isActive = shouldBeActive;
          proj.updatedAt = now;
        }
      }
    }
    const updated = this.projects.get(`${telegramUserId}:${target.projectKey}`);
    return updated ? { ...updated } : null;
  }

  async archiveProject(
    telegramUserId: number,
    projectKey: string,
  ): Promise<ProjectRecord | null> {
    return this.updateProject(telegramUserId, projectKey, { status: 'archived' });
  }

  async deleteProject(telegramUserId: number, projectKey: string): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'project_delete');
    const cleanKey = normalizeProjectKey(projectKey);
    if (!cleanKey) return false;
    const removed = this.projects.delete(`${telegramUserId}:${cleanKey}`);
    if (!removed) return false;

    for (let i = this.projectTasks.length - 1; i >= 0; i -= 1) {
      const t = this.projectTasks[i];
      if (t.telegramUserId === telegramUserId && t.projectKey === cleanKey) {
        this.projectTasks.splice(i, 1);
      }
    }
    for (let i = this.projectDecisions.length - 1; i >= 0; i -= 1) {
      const d = this.projectDecisions[i];
      if (d.telegramUserId === telegramUserId && d.projectKey === cleanKey) {
        this.projectDecisions.splice(i, 1);
      }
    }
    return true;
  }

  async getProjectWorkspace(
    telegramUserId: number,
    projectKey: string,
  ): Promise<ProjectWorkspaceSnapshot | null> {
    const project = await this.getProject(telegramUserId, projectKey);
    if (!project) return null;
    const [tasks, decisions, memories] = await Promise.all([
      this.listProjectTasks(telegramUserId, project.projectKey, 'all'),
      this.listProjectDecisions(telegramUserId, project.projectKey, 'all'),
      this.listMemories(telegramUserId, { projectKey: project.projectKey, limit: 50 }),
    ]);
    return { project, tasks, decisions, memories };
  }

  async createProjectTask(input: CreateProjectTaskInput): Promise<ProjectTask> {
    assertValidTelegramUserId(input.telegramUserId, 'project_task_create');
    const cleanProjectKey = normalizeProjectKey(input.projectKey);
    if (!cleanProjectKey || !this.projects.has(`${input.telegramUserId}:${cleanProjectKey}`)) {
      throw new Error(`Project "${input.projectKey}" not found.`);
    }

    const title = String(input.title ?? '').trim().slice(0, 220);
    if (!title) {
      throw new Error('Task title cannot be empty.');
    }
    const description = String(input.description ?? '').trim().slice(0, 1000);
    assertNoSecretsInText('task title', cleanProjectKey, title);
    assertNoSecretsInText('task description', cleanProjectKey, description);

    if (input.dependsOnTaskId) {
      const dep = this.projectTasks.find(
        (t) =>
          t.id === input.dependsOnTaskId &&
          t.telegramUserId === input.telegramUserId &&
          t.projectKey === cleanProjectKey,
      );
      if (!dep) {
        throw new Error('Dependency task not found in this project.');
      }
    }

    const now = new Date().toISOString();
    const status = normalizeTaskStatus(input.status, 'todo');
    const task: ProjectTask = {
      id: crypto.randomUUID(),
      telegramUserId: input.telegramUserId,
      projectKey: cleanProjectKey,
      title,
      description,
      priority: normalizeProjectPriority(input.priority, 'medium'),
      status,
      dueAt: input.dueAt ?? null,
      dependsOnTaskId: input.dependsOnTaskId ?? null,
      reminderId: input.reminderId ?? null,
      completedAt: status === 'completed' ? now : null,
      createdAt: now,
      updatedAt: now,
    };
    this.projectTasks.push(task);
    return { ...task };
  }

  async listProjectTasks(
    telegramUserId: number,
    projectKey: string,
    status: ProjectTaskStatus | 'open' | 'all' = 'all',
  ): Promise<ProjectTask[]> {
    assertValidTelegramUserId(telegramUserId, 'project_task_list');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return [];
    return this.projectTasks
      .filter((t) => t.telegramUserId === telegramUserId && t.projectKey === cleanProjectKey)
      .filter((t) => {
        if (status === 'all') return true;
        if (status === 'open') return t.status !== 'completed' && t.status !== 'cancelled';
        return t.status === status;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((t) => ({ ...t }));
  }

  async updateProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskId: string,
    input: UpdateProjectTaskInput,
  ): Promise<ProjectTask | null> {
    assertValidTelegramUserId(telegramUserId, 'project_task_update');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return null;
    const task = this.projectTasks.find(
      (t) =>
        t.id === taskId &&
        t.telegramUserId === telegramUserId &&
        t.projectKey === cleanProjectKey,
    );
    if (!task) return null;

    if (input.title !== undefined) {
      const nextTitle = String(input.title).trim().slice(0, 220);
      if (!nextTitle) throw new Error('Task title cannot be empty.');
      assertNoSecretsInText('task title', cleanProjectKey, nextTitle);
      task.title = nextTitle;
    }
    if (input.description !== undefined) {
      const nextDesc = String(input.description).trim().slice(0, 1000);
      assertNoSecretsInText('task description', cleanProjectKey, nextDesc);
      task.description = nextDesc;
    }
    if (input.priority !== undefined) {
      task.priority = normalizeProjectPriority(input.priority, task.priority);
    }
    if (input.dueAt !== undefined) {
      task.dueAt = input.dueAt;
    }
    if (input.reminderId !== undefined) {
      task.reminderId = input.reminderId;
    }
    if (input.dependsOnTaskId !== undefined) {
      if (input.dependsOnTaskId === null || input.dependsOnTaskId === '') {
        task.dependsOnTaskId = null;
      } else {
        const sameProjectTasks = this.projectTasks.filter(
          (t) => t.telegramUserId === telegramUserId && t.projectKey === cleanProjectKey,
        );
        const depExists = sameProjectTasks.some((t) => t.id === input.dependsOnTaskId);
        if (!depExists) {
          throw new Error('Dependency task not found in this project.');
        }
        if (detectTaskDependencyCycle(task.id, input.dependsOnTaskId, sameProjectTasks)) {
          throw new Error('Task dependency cycle detected. A task cannot depend on itself or a descendant.');
        }
        task.dependsOnTaskId = input.dependsOnTaskId;
      }
    }
    if (input.status !== undefined) {
      task.status = normalizeTaskStatus(input.status, task.status);
      task.completedAt = task.status === 'completed' ? new Date().toISOString() : null;
    }
    task.updatedAt = new Date().toISOString();
    return { ...task };
  }

  async completeProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskIdOrTitle: string,
  ): Promise<ProjectTask | null> {
    assertValidTelegramUserId(telegramUserId, 'project_task_complete');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return null;
    const needle = taskIdOrTitle.trim().toLowerCase();
    const task = this.projectTasks.find(
      (t) =>
        t.telegramUserId === telegramUserId &&
        t.projectKey === cleanProjectKey &&
        t.status !== 'completed' &&
        (t.id.toLowerCase() === needle || t.title.toLowerCase().includes(needle)),
    );
    if (!task) return null;
    const updated = await this.updateProjectTask(telegramUserId, cleanProjectKey, task.id, {
      status: 'completed',
    });
    if (updated?.reminderId) {
      await this.completeReminder(telegramUserId, updated.reminderId).catch(() => null);
    }
    return updated;
  }

  async deleteProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskId: string,
  ): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'project_task_delete');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return false;
    const idx = this.projectTasks.findIndex(
      (t) =>
        t.id === taskId &&
        t.telegramUserId === telegramUserId &&
        t.projectKey === cleanProjectKey,
    );
    if (idx === -1) return false;
    this.projectTasks.splice(idx, 1);
    for (const t of this.projectTasks) {
      if (t.dependsOnTaskId === taskId) {
        t.dependsOnTaskId = null;
      }
    }
    return true;
  }

  async recordProjectDecision(input: RecordProjectDecisionInput): Promise<ProjectDecision> {
    assertValidTelegramUserId(input.telegramUserId, 'project_decision_record');
    const cleanProjectKey = normalizeProjectKey(input.projectKey);
    if (!cleanProjectKey || !this.projects.has(`${input.telegramUserId}:${cleanProjectKey}`)) {
      throw new Error(`Project "${input.projectKey}" not found.`);
    }

    const title = String(input.title ?? '').trim().slice(0, 180);
    const summary = String(input.summary ?? '').trim().slice(0, 1000);
    const reason = String(input.reason ?? '').trim().slice(0, 1000);
    if (!title || !summary) {
      throw new Error('Decision title and summary are required.');
    }
    const decisionKey = normalizeDecisionKey(input.decisionKey || title);
    assertNoSecretsInText('decision title', decisionKey, title);
    assertNoSecretsInText('decision summary', decisionKey, summary);
    assertNoSecretsInText('decision reason', decisionKey, reason);

    const now = new Date().toISOString();
    const record: ProjectDecision = {
      id: crypto.randomUUID(),
      telegramUserId: input.telegramUserId,
      projectKey: cleanProjectKey,
      decisionKey,
      title,
      summary,
      reason,
      status: 'active',
      decidedAt: input.decidedAt ?? now,
      supersededByDecisionId: null,
      createdAt: now,
      updatedAt: now,
    };

    if (input.supersedeDecisionId) {
      const old = this.projectDecisions.find(
        (d) =>
          d.id === input.supersedeDecisionId &&
          d.telegramUserId === input.telegramUserId &&
          d.projectKey === cleanProjectKey,
      );
      if (old) {
        old.status = 'superseded';
        old.supersededByDecisionId = record.id;
        if (old.decisionKey === decisionKey) {
          const suffix = `_v${Date.now().toString(36).slice(-4)}`;
          old.decisionKey = `${old.decisionKey.slice(0, 80 - suffix.length)}${suffix}`;
        }
        old.updatedAt = now;
      }
    }

    const exactCollision = this.projectDecisions.find(
      (d) =>
        d.telegramUserId === input.telegramUserId &&
        d.projectKey === cleanProjectKey &&
        d.decisionKey === decisionKey,
    );
    if (exactCollision) {
      const suffix = `_v${Date.now().toString(36).slice(-4)}`;
      exactCollision.status = 'superseded';
      exactCollision.supersededByDecisionId = record.id;
      exactCollision.decisionKey = `${exactCollision.decisionKey.slice(0, 80 - suffix.length)}${suffix}`;
      exactCollision.updatedAt = now;
    }

    this.projectDecisions.push(record);
    return { ...record };
  }

  async listProjectDecisions(
    telegramUserId: number,
    projectKey: string,
    status: ProjectDecisionStatus | 'all' = 'all',
  ): Promise<ProjectDecision[]> {
    assertValidTelegramUserId(telegramUserId, 'project_decision_list');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return [];
    return this.projectDecisions
      .filter((d) => d.telegramUserId === telegramUserId && d.projectKey === cleanProjectKey)
      .filter((d) => status === 'all' || d.status === status)
      .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt))
      .map((d) => ({ ...d }));
  }

  async updateProjectDecisionStatus(
    telegramUserId: number,
    projectKey: string,
    decisionIdOrKey: string,
    status: ProjectDecisionStatus,
  ): Promise<ProjectDecision | null> {
    assertValidTelegramUserId(telegramUserId, 'project_decision_update');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return null;
    const needle = decisionIdOrKey.trim().toLowerCase();
    const match = this.projectDecisions.find(
      (d) =>
        d.telegramUserId === telegramUserId &&
        d.projectKey === cleanProjectKey &&
        (d.id.toLowerCase() === needle || d.decisionKey.toLowerCase() === needle),
    );
    if (!match) return null;
    match.status = normalizeDecisionStatus(status, match.status);
    match.updatedAt = new Date().toISOString();
    return { ...match };
  }

  async createGmailOAuthState(
    input: CreateGmailOAuthStateInput,
  ): Promise<GmailOAuthStateRecord> {
    assertValidTelegramUserId(input.telegramUserId, 'gmail_oauth_state_create');
    const now = new Date().toISOString();
    // Prune expired entries
    for (const [key, entry] of this.gmailOAuthStates) {
      if (entry.expiresAt <= now) {
        this.gmailOAuthStates.delete(key);
      }
    }
    const record: GmailOAuthStateRecord = {
      id: crypto.randomUUID(),
      stateHash: input.stateHash,
      telegramUserId: input.telegramUserId,
      chatId: input.chatId,
      encryptedCodeVerifier: input.encryptedCodeVerifier,
      redirectUri: input.redirectUri,
      expiresAt: input.expiresAt,
      consumedAt: null,
      createdAt: now,
    };
    this.gmailOAuthStates.set(input.stateHash, record);
    return { ...record };
  }

  async consumeGmailOAuthState(
    stateHash: string,
    nowIso: string = new Date().toISOString(),
  ): Promise<GmailOAuthStateRecord | null> {
    const entry = this.gmailOAuthStates.get(stateHash);
    if (!entry) return null;
    if (entry.consumedAt) return null;
    if (entry.expiresAt <= nowIso) {
      this.gmailOAuthStates.delete(stateHash);
      return null;
    }
    entry.consumedAt = nowIso;
    return { ...entry };
  }

  async deleteGmailOAuthStatesForUser(telegramUserId: number): Promise<number> {
    assertValidTelegramUserId(telegramUserId, 'gmail_oauth_state_delete');
    let removed = 0;
    for (const [key, entry] of this.gmailOAuthStates) {
      if (entry.telegramUserId === telegramUserId) {
        this.gmailOAuthStates.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async upsertGmailConnection(
    input: UpsertGmailConnectionInput,
  ): Promise<GmailConnectionRecord> {
    assertValidTelegramUserId(input.telegramUserId, 'gmail_connection_upsert');
    const existing = this.gmailConnections.get(input.telegramUserId);
    const now = new Date().toISOString();
    const record: GmailConnectionRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      telegramUserId: input.telegramUserId,
      googleSub: input.googleSub ?? existing?.googleSub ?? null,
      email: input.email.trim(),
      displayName: input.displayName ?? existing?.displayName ?? null,
      scopes: [...input.scopes],
      encryptedRefreshToken: input.encryptedRefreshToken,
      tokenKeyVersion: input.tokenKeyVersion,
      status: input.status,
      connectedAt: existing?.connectedAt ?? now,
      lastRefreshedAt: input.lastRefreshedAt ?? existing?.lastRefreshedAt ?? null,
      lastError: input.lastError ?? null,
      updatedAt: now,
    };
    this.gmailConnections.set(input.telegramUserId, record);
    return { ...record, scopes: [...record.scopes] };
  }

  async getGmailConnection(telegramUserId: number): Promise<GmailConnectionRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'gmail_connection_get');
    const record = this.gmailConnections.get(telegramUserId);
    return record ? { ...record, scopes: [...record.scopes] } : null;
  }

  async updateGmailConnectionStatus(
    telegramUserId: number,
    status: GmailConnectionStatus,
    lastError: string | null = null,
  ): Promise<GmailConnectionRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'gmail_connection_status_update');
    const existing = this.gmailConnections.get(telegramUserId);
    if (!existing) return null;
    existing.status = status;
    existing.lastError = lastError;
    existing.updatedAt = new Date().toISOString();
    return { ...existing, scopes: [...existing.scopes] };
  }

  async deleteGmailConnection(telegramUserId: number): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'gmail_connection_delete');
    return this.gmailConnections.delete(telegramUserId);
  }

  async logIntegrationTask(): Promise<void> {
    // No-op in in-memory fallback
  }
}

const USER_CACHE_TTL_MS = 5 * 60_000;
const USER_COLUMNS =
  'telegram_user_id, username, first_name, voice_mode, preferred_voice, created_at, updated_at';
const MESSAGE_COLUMNS =
  'id, telegram_user_id, chat_id, role, input_type, content, metadata, created_at';
const MEMORY_COLUMNS =
  'id, telegram_user_id, category, memory_key, project_key, content, importance, created_at, updated_at';
const LEGACY_MEMORY_COLUMNS =
  'id, telegram_user_id, category, memory_key, content, importance, created_at, updated_at';
const REMINDER_COLUMNS = 'id, telegram_user_id, chat_id, title, due_at, status, created_at';
const PROJECT_COLUMNS =
  'id, telegram_user_id, project_key, name, description, status, priority, is_active, created_at, updated_at';
const PROJECT_TASK_COLUMNS =
  'id, telegram_user_id, project_key, title, description, priority, status, due_at, depends_on_task_id, reminder_id, completed_at, created_at, updated_at';
const PROJECT_DECISION_COLUMNS =
  'id, telegram_user_id, project_key, decision_key, title, summary, reason, status, decided_at, superseded_by_decision_id, created_at, updated_at';
const GMAIL_CONNECTION_COLUMNS =
  'id, telegram_user_id, google_sub, email, display_name, scopes, encrypted_refresh_token, token_key_version, status, connected_at, last_refreshed_at, last_error, updated_at';
const GMAIL_OAUTH_STATE_COLUMNS =
  'id, state_hash, telegram_user_id, chat_id, encrypted_code_verifier, redirect_uri, expires_at, consumed_at, created_at';

function isMissingProjectKeyColumnError(message: string | undefined): boolean {
  return Boolean(message && /project_key/i.test(message) && /does not exist|schema cache/i.test(message));
}

export function isMissingProjectsTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    /(projects|project_tasks|project_decisions)/i.test(message) &&
    /does not exist|schema cache|relation .* not found|could not find the table/i.test(message)
  );
}

export function isMissingGmailTablesError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    /(gmail_connections|gmail_oauth_states)/i.test(message) &&
    /does not exist|schema cache|relation .* not found|could not find the table/i.test(message)
  );
}

export class SupabaseStorageRepository implements StorageRepository {
  readonly mode = 'supabase' as const;
  private readonly client: SupabaseClient;
  private readonly userCache = new Map<number, { user: JarvisUser; cachedAt: number }>();

  constructor(supabaseUrl: string, serviceRoleKey: string, clientOverride?: SupabaseClient) {
    this.client =
      clientOverride ??
      createClient(supabaseUrl, serviceRoleKey, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      });
  }

  private fail(operation: string, message: string, meta?: Record<string, unknown>): never {
    log('error', 'supabase_query_failed', {
      operation,
      error: message,
      ...meta,
    });
    throw new Error(`Supabase ${operation} failed: ${message}`);
  }

  async upsertUser(input: UpsertUserInput, defaultVoice: TtsVoiceName): Promise<JarvisUser> {
    const cached = this.userCache.get(input.telegramUserId);
    const nextUsername = input.username ?? null;
    const nextFirstName = input.firstName ?? null;
    if (cached && Date.now() - cached.cachedAt < USER_CACHE_TTL_MS) {
      const profileUnchanged =
        (nextUsername === null || cached.user.username === nextUsername) &&
        (nextFirstName === null || cached.user.firstName === nextFirstName);
      if (profileUnchanged) {
        return cached.user;
      }
    }

    const { data: existing, error: fetchError } = await this.client
      .from('users')
      .select(USER_COLUMNS)
      .eq('telegram_user_id', input.telegramUserId)
      .maybeSingle();

    if (fetchError) {
      this.fail('user_lookup', fetchError.message, { telegramUserId: input.telegramUserId });
    }

    if (existing) {
      const mapped = mapUserRow(existing);
      const needsProfileUpdate =
        (nextUsername !== null && mapped.username !== nextUsername) ||
        (nextFirstName !== null && mapped.firstName !== nextFirstName);
      if (!needsProfileUpdate) {
        this.userCache.set(input.telegramUserId, { user: mapped, cachedAt: Date.now() });
        return mapped;
      }
    }

    const now = new Date().toISOString();
    const payload = {
      telegram_user_id: input.telegramUserId,
      username: input.username ?? existing?.username ?? null,
      first_name: input.firstName ?? existing?.first_name ?? null,
      voice_mode: existing?.voice_mode ?? 'auto',
      preferred_voice: existing?.preferred_voice ?? defaultVoice,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    const { data, error } = await this.client
      .from('users')
      .upsert(payload, { onConflict: 'telegram_user_id' })
      .select(USER_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('user_upsert', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
      });
    }

    const user = mapUserRow(data);
    this.userCache.set(input.telegramUserId, { user, cachedAt: Date.now() });
    return user;
  }

  async updateUserVoiceMode(
    telegramUserId: number,
    voiceMode: VoiceMode,
  ): Promise<JarvisUser | null> {
    const { data, error } = await this.client
      .from('users')
      .update({
        voice_mode: voiceMode,
        updated_at: new Date().toISOString(),
      })
      .eq('telegram_user_id', telegramUserId)
      .select(USER_COLUMNS)
      .maybeSingle();

    if (error) {
      this.fail('voice_mode_update', error.message, { telegramUserId });
    }
    if (!data) {
      this.userCache.delete(telegramUserId);
      return null;
    }
    const user = mapUserRow(data);
    this.userCache.set(telegramUserId, { user, cachedAt: Date.now() });
    return user;
  }

  async addMessage(input: AddMessageInput): Promise<ConversationMessage> {
    const { data, error } = await this.client
      .from('conversation_messages')
      .insert({
        telegram_user_id: input.telegramUserId,
        chat_id: input.chatId,
        role: input.role,
        input_type: input.inputType,
        content: input.content,
        metadata: input.metadata ?? {},
      })
      .select(MESSAGE_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('message_insert', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
        role: input.role,
      });
    }

    return mapMessageRow(data);
  }

  async getRecentMessages(
    telegramUserId: number,
    limit: number,
  ): Promise<ConversationMessage[]> {
    const { data, error } = await this.client
      .from('conversation_messages')
      .select(MESSAGE_COLUMNS)
      .eq('telegram_user_id', telegramUserId)
      .order('created_at', { ascending: false })
      .limit(Math.max(1, limit));

    if (error) {
      this.fail('message_fetch', error.message, { telegramUserId });
    }

    return (data ?? []).reverse().map(mapMessageRow);
  }

  async clearConversationHistory(telegramUserId: number): Promise<number> {
    const { data, error } = await this.client
      .from('conversation_messages')
      .delete()
      .eq('telegram_user_id', telegramUserId)
      .select('id');

    if (error) {
      this.fail('history_clear', error.message, { telegramUserId });
    }
    return data?.length ?? 0;
  }

  async upsertMemory(input: UpsertMemoryInput): Promise<UserMemory> {
    const clean = validateAndNormalizeMemoryInput(input);
    const now = new Date().toISOString();
    const fullPayload = {
      telegram_user_id: input.telegramUserId,
      category: clean.category,
      memory_key: clean.memoryKey,
      project_key: clean.projectKey,
      content: clean.content,
      importance: clean.importance,
      updated_at: now,
    };

    const { data, error } = await this.client
      .from('user_memories')
      .upsert(fullPayload, { onConflict: 'telegram_user_id,memory_key' })
      .select(MEMORY_COLUMNS)
      .single();

    if (error && isMissingProjectKeyColumnError(error.message)) {
      log('warn', 'supabase_user_memories_legacy_schema_fallback', {
        operation: 'memory_upsert',
      });
      const { project_key: _ignored, ...legacyPayload } = fullPayload;
      const legacyRes = await this.client
        .from('user_memories')
        .upsert(legacyPayload, { onConflict: 'telegram_user_id,memory_key' })
        .select(LEGACY_MEMORY_COLUMNS)
        .single();
      if (legacyRes.error || !legacyRes.data) {
        this.fail('memory_upsert', legacyRes.error?.message ?? 'no data returned', {
          telegramUserId: input.telegramUserId,
          memoryKey: clean.memoryKey,
        });
      }
      return mapMemoryRow(legacyRes.data);
    }

    if (error || !data) {
      this.fail('memory_upsert', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
        memoryKey: clean.memoryKey,
      });
    }

    return mapMemoryRow(data);
  }

  async getMemory(telegramUserId: number, memoryKey: string): Promise<UserMemory | null> {
    assertValidTelegramUserId(telegramUserId, 'memory_get');
    const cleanKey = normalizeMemoryKey(memoryKey);
    const { data, error } = await this.client
      .from('user_memories')
      .select(MEMORY_COLUMNS)
      .eq('telegram_user_id', telegramUserId)
      .eq('memory_key', cleanKey)
      .maybeSingle();

    if (error && isMissingProjectKeyColumnError(error.message)) {
      const legacyRes = await this.client
        .from('user_memories')
        .select(LEGACY_MEMORY_COLUMNS)
        .eq('telegram_user_id', telegramUserId)
        .eq('memory_key', cleanKey)
        .maybeSingle();
      if (legacyRes.error) {
        this.fail('memory_get', legacyRes.error.message, { telegramUserId, memoryKey: cleanKey });
      }
      return legacyRes.data ? mapMemoryRow(legacyRes.data) : null;
    }

    if (error) {
      this.fail('memory_get', error.message, { telegramUserId, memoryKey: cleanKey });
    }
    return data ? mapMemoryRow(data) : null;
  }

  async listMemories(
    telegramUserId: number,
    limitOrOptions: number | MemoryListOptions = 25,
  ): Promise<UserMemory[]> {
    assertValidTelegramUserId(telegramUserId, 'memory_list');
    const opts: MemoryListOptions =
      typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions;
    const limit = Math.max(1, opts.limit ?? 25);
    const projectFilter = normalizeProjectKey(opts.projectKey);

    let query = this.client
      .from('user_memories')
      .select(MEMORY_COLUMNS)
      .eq('telegram_user_id', telegramUserId);

    if (opts.category) {
      query = query.eq('category', opts.category);
    }
    if (projectFilter) {
      query = query.eq('project_key', projectFilter);
    }

    const { data, error } = await query
      .order('importance', { ascending: false })
      .order('updated_at', { ascending: false })
      .limit(limit);

    if (error && isMissingProjectKeyColumnError(error.message)) {
      log('warn', 'supabase_user_memories_legacy_schema_fallback', {
        operation: 'memory_list',
      });
      const legacyRes = await this.client
        .from('user_memories')
        .select(LEGACY_MEMORY_COLUMNS)
        .eq('telegram_user_id', telegramUserId)
        .order('importance', { ascending: false })
        .order('updated_at', { ascending: false })
        .limit(limit);
      if (legacyRes.error) {
        this.fail('memory_list', legacyRes.error.message, { telegramUserId });
      }
      return (legacyRes.data ?? [])
        .map(mapMemoryRow)
        .filter((m) => !opts.category || m.category === opts.category);
    }

    if (error) {
      this.fail('memory_list', error.message, { telegramUserId });
    }

    return (data ?? []).map(mapMemoryRow);
  }

  async searchMemories(
    telegramUserId: number,
    query: string,
    options: MemoryListOptions = {},
  ): Promise<UserMemory[]> {
    const memories = await this.listMemories(telegramUserId, {
      limit: 100,
      category: options.category,
      projectKey: options.projectKey,
    });
    return searchUserMemories(memories, query, options.limit ?? 15);
  }

  async deleteMemory(telegramUserId: number, memoryKey: string): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'memory_delete');
    const cleanKey = normalizeMemoryKey(memoryKey);
    const { data, error } = await this.client
      .from('user_memories')
      .delete()
      .eq('telegram_user_id', telegramUserId)
      .eq('memory_key', cleanKey)
      .select('id');

    if (error) {
      this.fail('memory_delete', error.message, { telegramUserId, memoryKey: cleanKey });
    }
    return (data?.length ?? 0) > 0;
  }

  async createReminder(input: CreateReminderInput): Promise<ReminderRecord> {
    const { data, error } = await this.client
      .from('reminders')
      .insert({
        telegram_user_id: input.telegramUserId,
        chat_id: input.chatId,
        title: input.title.trim().slice(0, 280),
        due_at: input.dueAt ?? null,
        status: 'pending',
      })
      .select(REMINDER_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('reminder_insert', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
      });
    }

    return mapReminderRow(data);
  }

  async listReminders(
    telegramUserId: number,
    status: 'pending' | 'completed' | 'all' = 'pending',
  ): Promise<ReminderRecord[]> {
    let query = this.client
      .from('reminders')
      .select(REMINDER_COLUMNS)
      .eq('telegram_user_id', telegramUserId)
      .order('created_at', { ascending: false })
      .limit(20);

    if (status !== 'all') {
      query = query.eq('status', status);
    }

    const { data, error } = await query;
    if (error) {
      this.fail('reminder_list', error.message, { telegramUserId, status });
    }

    return (data ?? []).map(mapReminderRow);
  }

  async completeReminder(
    telegramUserId: number,
    titleOrId: string,
  ): Promise<ReminderRecord | null> {
    const pending = await this.listReminders(telegramUserId, 'pending');
    const needle = titleOrId.trim().toLowerCase();
    const target = pending.find(
      (r) => r.id.toLowerCase() === needle || r.title.toLowerCase().includes(needle),
    );
    if (!target) {
      return null;
    }

    const { data, error } = await this.client
      .from('reminders')
      .update({ status: 'completed' })
      .eq('id', target.id)
      .eq('telegram_user_id', telegramUserId)
      .select(REMINDER_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('reminder_complete', error?.message ?? 'no data returned', {
        telegramUserId,
        reminderId: target.id,
      });
    }

    return mapReminderRow(data);
  }

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    assertValidTelegramUserId(input.telegramUserId, 'project_create');
    const name = String(input.name ?? '').trim().slice(0, 120);
    if (!name) {
      throw new Error('Project name cannot be empty.');
    }
    const description = String(input.description ?? '').trim().slice(0, 1000);
    const projectKey = deriveProjectKeyFromName(name, input.projectKey);
    assertNoSecretsInText('project name', projectKey, name);
    assertNoSecretsInText('project description', projectKey, description);

    const existing = await this.listProjects(input.telegramUserId, true);
    const dup = checkDuplicateProject({ projectKey, name }, existing);
    if (dup.isDuplicate) {
      throw new Error(dup.reason ?? 'Duplicate project already exists.');
    }

    const shouldActivate = input.setActive === true;
    if (shouldActivate) {
      await this.client
        .from('projects')
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq('telegram_user_id', input.telegramUserId)
        .eq('is_active', true);
    }

    const now = new Date().toISOString();
    const { data, error } = await this.client
      .from('projects')
      .insert({
        telegram_user_id: input.telegramUserId,
        project_key: projectKey,
        name,
        description,
        status: normalizeProjectStatus(input.status, 'active'),
        priority: normalizeProjectPriority(input.priority, 'medium'),
        is_active: shouldActivate,
        updated_at: now,
      })
      .select(PROJECT_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('project_create', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
        projectKey,
      });
    }
    return mapProjectRow(data);
  }

  async getProject(
    telegramUserId: number,
    projectKeyOrName: string,
  ): Promise<ProjectRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'project_get');
    const all = await this.listProjects(telegramUserId, true);
    return resolveProjectByKeyOrName(projectKeyOrName, all).match;
  }

  async listProjects(
    telegramUserId: number,
    includeArchived: boolean = false,
  ): Promise<ProjectRecord[]> {
    assertValidTelegramUserId(telegramUserId, 'project_list');
    let query = this.client
      .from('projects')
      .select(PROJECT_COLUMNS)
      .eq('telegram_user_id', telegramUserId);

    if (!includeArchived) {
      query = query.neq('status', 'archived');
    }

    const { data, error } = await query
      .order('is_active', { ascending: false })
      .order('updated_at', { ascending: false })
      .limit(100);

    if (error) {
      this.fail('project_list', error.message, { telegramUserId });
    }
    return (data ?? []).map(mapProjectRow);
  }

  async updateProject(
    telegramUserId: number,
    projectKey: string,
    input: UpdateProjectInput,
  ): Promise<ProjectRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'project_update');
    const cleanKey = normalizeProjectKey(projectKey);
    if (!cleanKey) return null;

    const existing = await this.getProject(telegramUserId, cleanKey);
    if (!existing) return null;

    const nextName =
      input.name !== undefined ? String(input.name).trim().slice(0, 120) : existing.name;
    if (!nextName) {
      throw new Error('Project name cannot be empty.');
    }
    const nextDescription =
      input.description !== undefined
        ? String(input.description).trim().slice(0, 1000)
        : existing.description;

    assertNoSecretsInText('project name', existing.projectKey, nextName);
    assertNoSecretsInText('project description', existing.projectKey, nextDescription);

    if (normalizeComparableName(nextName) !== normalizeComparableName(existing.name)) {
      const all = await this.listProjects(telegramUserId, true);
      const conflict = all.find(
        (p) =>
          p.projectKey !== existing.projectKey &&
          normalizeComparableName(p.name) === normalizeComparableName(nextName),
      );
      if (conflict) {
        throw new Error(
          `A project named "${conflict.name}" already exists (key: "${conflict.projectKey}").`,
        );
      }
    }

    const nextStatus =
      input.status !== undefined
        ? normalizeProjectStatus(input.status, existing.status)
        : existing.status;

    const { data, error } = await this.client
      .from('projects')
      .update({
        name: nextName,
        description: nextDescription,
        status: nextStatus,
        priority:
          input.priority !== undefined
            ? normalizeProjectPriority(input.priority, existing.priority)
            : existing.priority,
        is_active: nextStatus === 'archived' ? false : existing.isActive,
        updated_at: new Date().toISOString(),
      })
      .eq('telegram_user_id', telegramUserId)
      .eq('project_key', existing.projectKey)
      .select(PROJECT_COLUMNS)
      .maybeSingle();

    if (error) {
      this.fail('project_update', error.message, {
        telegramUserId,
        projectKey: existing.projectKey,
      });
    }
    return data ? mapProjectRow(data) : null;
  }

  async switchActiveProject(
    telegramUserId: number,
    projectKeyOrNull: string | null,
  ): Promise<ProjectRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'project_switch');
    const now = new Date().toISOString();

    if (projectKeyOrNull === null) {
      const { error } = await this.client
        .from('projects')
        .update({ is_active: false, updated_at: now })
        .eq('telegram_user_id', telegramUserId)
        .eq('is_active', true);
      if (error) {
        this.fail('project_switch', error.message, { telegramUserId });
      }
      return null;
    }

    const target = await this.getProject(telegramUserId, projectKeyOrNull);
    if (!target) return null;
    if (target.status === 'archived') {
      throw new Error(`Project "${target.name}" is archived. Unarchive it before switching.`);
    }

    // Clear existing active flag first to satisfy partial unique index idx_projects_user_single_active
    const { error: clearErr } = await this.client
      .from('projects')
      .update({ is_active: false, updated_at: now })
      .eq('telegram_user_id', telegramUserId)
      .eq('is_active', true);
    if (clearErr) {
      this.fail('project_switch', clearErr.message, { telegramUserId });
    }

    const { data, error } = await this.client
      .from('projects')
      .update({ is_active: true, updated_at: now })
      .eq('telegram_user_id', telegramUserId)
      .eq('project_key', target.projectKey)
      .select(PROJECT_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('project_switch', error?.message ?? 'no data returned', {
        telegramUserId,
        projectKey: target.projectKey,
      });
    }
    return mapProjectRow(data);
  }

  async archiveProject(
    telegramUserId: number,
    projectKey: string,
  ): Promise<ProjectRecord | null> {
    return this.updateProject(telegramUserId, projectKey, { status: 'archived' });
  }

  async deleteProject(telegramUserId: number, projectKey: string): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'project_delete');
    const cleanKey = normalizeProjectKey(projectKey);
    if (!cleanKey) return false;
    const { data, error } = await this.client
      .from('projects')
      .delete()
      .eq('telegram_user_id', telegramUserId)
      .eq('project_key', cleanKey)
      .select('id');

    if (error) {
      this.fail('project_delete', error.message, { telegramUserId, projectKey: cleanKey });
    }
    return (data?.length ?? 0) > 0;
  }

  async getProjectWorkspace(
    telegramUserId: number,
    projectKey: string,
  ): Promise<ProjectWorkspaceSnapshot | null> {
    const project = await this.getProject(telegramUserId, projectKey);
    if (!project) return null;
    const [tasks, decisions, memories] = await Promise.all([
      this.listProjectTasks(telegramUserId, project.projectKey, 'all'),
      this.listProjectDecisions(telegramUserId, project.projectKey, 'all'),
      this.listMemories(telegramUserId, { projectKey: project.projectKey, limit: 50 }),
    ]);
    return { project, tasks, decisions, memories };
  }

  async createProjectTask(input: CreateProjectTaskInput): Promise<ProjectTask> {
    assertValidTelegramUserId(input.telegramUserId, 'project_task_create');
    const cleanProjectKey = normalizeProjectKey(input.projectKey);
    if (!cleanProjectKey) {
      throw new Error('Project key is required.');
    }
    const project = await this.getProject(input.telegramUserId, cleanProjectKey);
    if (!project) {
      throw new Error(`Project "${input.projectKey}" not found.`);
    }

    const title = String(input.title ?? '').trim().slice(0, 220);
    if (!title) {
      throw new Error('Task title cannot be empty.');
    }
    const description = String(input.description ?? '').trim().slice(0, 1000);
    assertNoSecretsInText('task title', project.projectKey, title);
    assertNoSecretsInText('task description', project.projectKey, description);

    if (input.dependsOnTaskId) {
      const { data: dep, error: depErr } = await this.client
        .from('project_tasks')
        .select('id')
        .eq('id', input.dependsOnTaskId)
        .eq('telegram_user_id', input.telegramUserId)
        .eq('project_key', project.projectKey)
        .maybeSingle();
      if (depErr) {
        this.fail('project_task_dep_check', depErr.message, {
          telegramUserId: input.telegramUserId,
          projectKey: project.projectKey,
        });
      }
      if (!dep) {
        throw new Error('Dependency task not found in this project.');
      }
    }

    const status = normalizeTaskStatus(input.status, 'todo');
    const now = new Date().toISOString();
    const { data, error } = await this.client
      .from('project_tasks')
      .insert({
        telegram_user_id: input.telegramUserId,
        project_key: project.projectKey,
        title,
        description,
        priority: normalizeProjectPriority(input.priority, 'medium'),
        status,
        due_at: input.dueAt ?? null,
        depends_on_task_id: input.dependsOnTaskId ?? null,
        reminder_id: input.reminderId ?? null,
        completed_at: status === 'completed' ? now : null,
        updated_at: now,
      })
      .select(PROJECT_TASK_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('project_task_create', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
        projectKey: project.projectKey,
      });
    }
    return mapProjectTaskRow(data);
  }

  async listProjectTasks(
    telegramUserId: number,
    projectKey: string,
    status: ProjectTaskStatus | 'open' | 'all' = 'all',
  ): Promise<ProjectTask[]> {
    assertValidTelegramUserId(telegramUserId, 'project_task_list');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return [];

    let query = this.client
      .from('project_tasks')
      .select(PROJECT_TASK_COLUMNS)
      .eq('telegram_user_id', telegramUserId)
      .eq('project_key', cleanProjectKey);

    if (status === 'open') {
      query = query.not('status', 'in', '(completed,cancelled)');
    } else if (status !== 'all') {
      query = query.eq('status', status);
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) {
      this.fail('project_task_list', error.message, {
        telegramUserId,
        projectKey: cleanProjectKey,
      });
    }
    return (data ?? []).map(mapProjectTaskRow);
  }

  async updateProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskId: string,
    input: UpdateProjectTaskInput,
  ): Promise<ProjectTask | null> {
    assertValidTelegramUserId(telegramUserId, 'project_task_update');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return null;

    const tasks = await this.listProjectTasks(telegramUserId, cleanProjectKey, 'all');
    const existing = tasks.find((t) => t.id === taskId);
    if (!existing) return null;

    const payload: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (input.title !== undefined) {
      const nextTitle = String(input.title).trim().slice(0, 220);
      if (!nextTitle) throw new Error('Task title cannot be empty.');
      assertNoSecretsInText('task title', cleanProjectKey, nextTitle);
      payload.title = nextTitle;
    }
    if (input.description !== undefined) {
      const nextDesc = String(input.description).trim().slice(0, 1000);
      assertNoSecretsInText('task description', cleanProjectKey, nextDesc);
      payload.description = nextDesc;
    }
    if (input.priority !== undefined) {
      payload.priority = normalizeProjectPriority(input.priority, existing.priority);
    }
    if (input.dueAt !== undefined) {
      payload.due_at = input.dueAt;
    }
    if (input.reminderId !== undefined) {
      payload.reminder_id = input.reminderId;
    }
    if (input.dependsOnTaskId !== undefined) {
      if (input.dependsOnTaskId === null || input.dependsOnTaskId === '') {
        payload.depends_on_task_id = null;
      } else {
        if (!tasks.some((t) => t.id === input.dependsOnTaskId)) {
          throw new Error('Dependency task not found in this project.');
        }
        if (detectTaskDependencyCycle(existing.id, input.dependsOnTaskId, tasks)) {
          throw new Error('Task dependency cycle detected. A task cannot depend on itself or a descendant.');
        }
        payload.depends_on_task_id = input.dependsOnTaskId;
      }
    }
    if (input.status !== undefined) {
      const nextStatus = normalizeTaskStatus(input.status, existing.status);
      payload.status = nextStatus;
      payload.completed_at = nextStatus === 'completed' ? new Date().toISOString() : null;
    }

    const { data, error } = await this.client
      .from('project_tasks')
      .update(payload)
      .eq('id', existing.id)
      .eq('telegram_user_id', telegramUserId)
      .eq('project_key', cleanProjectKey)
      .select(PROJECT_TASK_COLUMNS)
      .maybeSingle();

    if (error) {
      this.fail('project_task_update', error.message, {
        telegramUserId,
        projectKey: cleanProjectKey,
        taskId: existing.id,
      });
    }
    return data ? mapProjectTaskRow(data) : null;
  }

  async completeProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskIdOrTitle: string,
  ): Promise<ProjectTask | null> {
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return null;
    const open = await this.listProjectTasks(telegramUserId, cleanProjectKey, 'open');
    const needle = taskIdOrTitle.trim().toLowerCase();
    const match = open.find(
      (t) => t.id.toLowerCase() === needle || t.title.toLowerCase().includes(needle),
    );
    if (!match) return null;
    const updated = await this.updateProjectTask(telegramUserId, cleanProjectKey, match.id, {
      status: 'completed',
    });
    if (updated?.reminderId) {
      await this.completeReminder(telegramUserId, updated.reminderId).catch(() => null);
    }
    return updated;
  }

  async deleteProjectTask(
    telegramUserId: number,
    projectKey: string,
    taskId: string,
  ): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'project_task_delete');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return false;
    const { data, error } = await this.client
      .from('project_tasks')
      .delete()
      .eq('id', taskId)
      .eq('telegram_user_id', telegramUserId)
      .eq('project_key', cleanProjectKey)
      .select('id');

    if (error) {
      this.fail('project_task_delete', error.message, {
        telegramUserId,
        projectKey: cleanProjectKey,
        taskId,
      });
    }
    return (data?.length ?? 0) > 0;
  }

  async recordProjectDecision(input: RecordProjectDecisionInput): Promise<ProjectDecision> {
    assertValidTelegramUserId(input.telegramUserId, 'project_decision_record');
    const cleanProjectKey = normalizeProjectKey(input.projectKey);
    if (!cleanProjectKey) {
      throw new Error('Project key is required.');
    }
    const project = await this.getProject(input.telegramUserId, cleanProjectKey);
    if (!project) {
      throw new Error(`Project "${input.projectKey}" not found.`);
    }

    const title = String(input.title ?? '').trim().slice(0, 180);
    const summary = String(input.summary ?? '').trim().slice(0, 1000);
    const reason = String(input.reason ?? '').trim().slice(0, 1000);
    if (!title || !summary) {
      throw new Error('Decision title and summary are required.');
    }
    const decisionKey = normalizeDecisionKey(input.decisionKey || title);
    assertNoSecretsInText('decision title', decisionKey, title);
    assertNoSecretsInText('decision summary', decisionKey, summary);
    assertNoSecretsInText('decision reason', decisionKey, reason);

    const existingDecisions = await this.listProjectDecisions(
      input.telegramUserId,
      project.projectKey,
      'all',
    );
    const now = new Date().toISOString();
    const toArchive = existingDecisions.filter(
      (d) => d.decisionKey === decisionKey || (input.supersedeDecisionId && d.id === input.supersedeDecisionId),
    );

    for (const old of toArchive) {
      const nextOldKey =
        old.decisionKey === decisionKey
          ? `${old.decisionKey.slice(0, 74)}_v${Date.now().toString(36).slice(-4)}`
          : old.decisionKey;
      await this.client
        .from('project_decisions')
        .update({
          decision_key: nextOldKey,
          status: 'superseded',
          updated_at: now,
        })
        .eq('id', old.id)
        .eq('telegram_user_id', input.telegramUserId);
    }

    const { data, error } = await this.client
      .from('project_decisions')
      .insert({
        telegram_user_id: input.telegramUserId,
        project_key: project.projectKey,
        decision_key: decisionKey,
        title,
        summary,
        reason,
        status: 'active',
        decided_at: input.decidedAt ?? now,
        updated_at: now,
      })
      .select(PROJECT_DECISION_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('project_decision_record', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
        projectKey: project.projectKey,
        decisionKey,
      });
    }

    const created = mapProjectDecisionRow(data);
    for (const old of toArchive) {
      await this.client
        .from('project_decisions')
        .update({ superseded_by_decision_id: created.id, updated_at: now })
        .eq('id', old.id)
        .eq('telegram_user_id', input.telegramUserId);
    }
    return created;
  }

  async listProjectDecisions(
    telegramUserId: number,
    projectKey: string,
    status: ProjectDecisionStatus | 'all' = 'all',
  ): Promise<ProjectDecision[]> {
    assertValidTelegramUserId(telegramUserId, 'project_decision_list');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return [];

    let query = this.client
      .from('project_decisions')
      .select(PROJECT_DECISION_COLUMNS)
      .eq('telegram_user_id', telegramUserId)
      .eq('project_key', cleanProjectKey);

    if (status !== 'all') {
      query = query.eq('status', status);
    }

    const { data, error } = await query
      .order('decided_at', { ascending: false })
      .limit(100);

    if (error) {
      this.fail('project_decision_list', error.message, {
        telegramUserId,
        projectKey: cleanProjectKey,
      });
    }
    return (data ?? []).map(mapProjectDecisionRow);
  }

  async updateProjectDecisionStatus(
    telegramUserId: number,
    projectKey: string,
    decisionIdOrKey: string,
    status: ProjectDecisionStatus,
  ): Promise<ProjectDecision | null> {
    assertValidTelegramUserId(telegramUserId, 'project_decision_update');
    const cleanProjectKey = normalizeProjectKey(projectKey);
    if (!cleanProjectKey) return null;

    const decisions = await this.listProjectDecisions(telegramUserId, cleanProjectKey, 'all');
    const needle = decisionIdOrKey.trim().toLowerCase();
    const target = decisions.find(
      (d) => d.id.toLowerCase() === needle || d.decisionKey.toLowerCase() === needle,
    );
    if (!target) return null;

    const { data, error } = await this.client
      .from('project_decisions')
      .update({
        status: normalizeDecisionStatus(status, target.status),
        updated_at: new Date().toISOString(),
      })
      .eq('id', target.id)
      .eq('telegram_user_id', telegramUserId)
      .select(PROJECT_DECISION_COLUMNS)
      .maybeSingle();

    if (error) {
      this.fail('project_decision_update', error.message, {
        telegramUserId,
        projectKey: cleanProjectKey,
        decisionId: target.id,
      });
    }
    return data ? mapProjectDecisionRow(data) : null;
  }

  async createGmailOAuthState(
    input: CreateGmailOAuthStateInput,
  ): Promise<GmailOAuthStateRecord> {
    assertValidTelegramUserId(input.telegramUserId, 'gmail_oauth_state_create');
    const { data, error } = await this.client
      .from('gmail_oauth_states')
      .insert({
        state_hash: input.stateHash,
        telegram_user_id: input.telegramUserId,
        chat_id: input.chatId,
        encrypted_code_verifier: input.encryptedCodeVerifier,
        redirect_uri: input.redirectUri,
        expires_at: input.expiresAt,
      })
      .select(GMAIL_OAUTH_STATE_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('gmail_oauth_state_create', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
      });
    }
    return mapGmailOAuthStateRow(data);
  }

  async consumeGmailOAuthState(
    stateHash: string,
    nowIso: string = new Date().toISOString(),
  ): Promise<GmailOAuthStateRecord | null> {
    const { data, error } = await this.client
      .from('gmail_oauth_states')
      .update({ consumed_at: nowIso })
      .eq('state_hash', stateHash)
      .is('consumed_at', null)
      .gt('expires_at', nowIso)
      .select(GMAIL_OAUTH_STATE_COLUMNS)
      .maybeSingle();

    if (error) {
      this.fail('gmail_oauth_state_consume', error.message);
    }
    return data ? mapGmailOAuthStateRow(data) : null;
  }

  async deleteGmailOAuthStatesForUser(telegramUserId: number): Promise<number> {
    assertValidTelegramUserId(telegramUserId, 'gmail_oauth_state_delete');
    const { data, error } = await this.client
      .from('gmail_oauth_states')
      .delete()
      .eq('telegram_user_id', telegramUserId)
      .select('id');

    if (error) {
      this.fail('gmail_oauth_state_delete', error.message, { telegramUserId });
    }
    return data?.length ?? 0;
  }

  async upsertGmailConnection(
    input: UpsertGmailConnectionInput,
  ): Promise<GmailConnectionRecord> {
    assertValidTelegramUserId(input.telegramUserId, 'gmail_connection_upsert');
    const now = new Date().toISOString();
    const { data, error } = await this.client
      .from('gmail_connections')
      .upsert(
        {
          telegram_user_id: input.telegramUserId,
          google_sub: input.googleSub ?? null,
          email: input.email.trim(),
          display_name: input.displayName ?? null,
          scopes: [...input.scopes],
          encrypted_refresh_token: input.encryptedRefreshToken,
          token_key_version: input.tokenKeyVersion,
          status: input.status,
          last_refreshed_at: input.lastRefreshedAt ?? null,
          last_error: input.lastError ?? null,
          updated_at: now,
        },
        { onConflict: 'telegram_user_id' },
      )
      .select(GMAIL_CONNECTION_COLUMNS)
      .single();

    if (error || !data) {
      this.fail('gmail_connection_upsert', error?.message ?? 'no data returned', {
        telegramUserId: input.telegramUserId,
      });
    }
    return mapGmailConnectionRow(data);
  }

  async getGmailConnection(telegramUserId: number): Promise<GmailConnectionRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'gmail_connection_get');
    const { data, error } = await this.client
      .from('gmail_connections')
      .select(GMAIL_CONNECTION_COLUMNS)
      .eq('telegram_user_id', telegramUserId)
      .maybeSingle();

    if (error) {
      this.fail('gmail_connection_get', error.message, { telegramUserId });
    }
    return data ? mapGmailConnectionRow(data) : null;
  }

  async updateGmailConnectionStatus(
    telegramUserId: number,
    status: GmailConnectionStatus,
    lastError: string | null = null,
  ): Promise<GmailConnectionRecord | null> {
    assertValidTelegramUserId(telegramUserId, 'gmail_connection_status_update');
    const { data, error } = await this.client
      .from('gmail_connections')
      .update({
        status,
        last_error: lastError,
        updated_at: new Date().toISOString(),
      })
      .eq('telegram_user_id', telegramUserId)
      .select(GMAIL_CONNECTION_COLUMNS)
      .maybeSingle();

    if (error) {
      this.fail('gmail_connection_status_update', error.message, { telegramUserId });
    }
    return data ? mapGmailConnectionRow(data) : null;
  }

  async deleteGmailConnection(telegramUserId: number): Promise<boolean> {
    assertValidTelegramUserId(telegramUserId, 'gmail_connection_delete');
    const { data, error } = await this.client
      .from('gmail_connections')
      .delete()
      .eq('telegram_user_id', telegramUserId)
      .select('id');

    if (error) {
      this.fail('gmail_connection_delete', error.message, { telegramUserId });
    }
    return (data?.length ?? 0) > 0;
  }

  async logIntegrationTask(
    telegramUserId: number,
    integrationName: string,
    action: string,
    payload: Record<string, unknown>,
    status: 'queued' | 'completed' | 'failed',
    result?: Record<string, unknown>,
  ): Promise<void> {
    const { error } = await this.client.from('integration_tasks').insert({
      telegram_user_id: telegramUserId,
      integration_name: integrationName,
      action,
      payload,
      status,
      result: result ?? null,
    });
    if (error) {
      log('error', 'supabase_integration_task_log_failed', {
        telegramUserId,
        integrationName,
        action,
        error: error.message,
      });
    }
  }
}

function mapUserRow(row: Record<string, unknown>): JarvisUser {
  return {
    telegramUserId: Number(row.telegram_user_id),
    username: (row.username as string | null) ?? null,
    firstName: (row.first_name as string | null) ?? null,
    voiceMode: (row.voice_mode as VoiceMode) ?? 'auto',
    preferredVoice: (row.preferred_voice as TtsVoiceName) ?? 'Kore',
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): ConversationMessage {
  return {
    id: String(row.id),
    telegramUserId: Number(row.telegram_user_id),
    chatId: Number(row.chat_id),
    role: row.role as MessageRole,
    inputType: row.input_type as InputModality,
    content: String(row.content),
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    createdAt: String(row.created_at),
  };
}

function mapMemoryRow(row: Record<string, unknown>): UserMemory {
  return {
    id: String(row.id),
    telegramUserId: Number(row.telegram_user_id),
    category: normalizeMemoryCategory(row.category),
    memoryKey: String(row.memory_key),
    projectKey: (row.project_key as string | null | undefined) ?? null,
    content: String(row.content),
    importance: Number(row.importance ?? 3),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapReminderRow(row: Record<string, unknown>): ReminderRecord {
  return {
    id: String(row.id),
    telegramUserId: Number(row.telegram_user_id),
    chatId: Number(row.chat_id),
    title: String(row.title),
    dueAt: (row.due_at as string | null) ?? null,
    status: row.status as ReminderRecord['status'],
    createdAt: String(row.created_at),
  };
}

function mapProjectRow(row: Record<string, unknown>): ProjectRecord {
  return {
    id: String(row.id),
    telegramUserId: Number(row.telegram_user_id),
    projectKey: String(row.project_key),
    name: String(row.name),
    description: String(row.description ?? ''),
    status: normalizeProjectStatus(row.status, 'active'),
    priority: normalizeProjectPriority(row.priority, 'medium'),
    isActive: Boolean(row.is_active),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapProjectTaskRow(row: Record<string, unknown>): ProjectTask {
  return {
    id: String(row.id),
    telegramUserId: Number(row.telegram_user_id),
    projectKey: String(row.project_key),
    title: String(row.title),
    description: String(row.description ?? ''),
    priority: normalizeProjectPriority(row.priority, 'medium'),
    status: normalizeTaskStatus(row.status, 'todo'),
    dueAt: (row.due_at as string | null) ?? null,
    dependsOnTaskId: (row.depends_on_task_id as string | null) ?? null,
    reminderId: (row.reminder_id as string | null) ?? null,
    completedAt: (row.completed_at as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapProjectDecisionRow(row: Record<string, unknown>): ProjectDecision {
  return {
    id: String(row.id),
    telegramUserId: Number(row.telegram_user_id),
    projectKey: String(row.project_key),
    decisionKey: String(row.decision_key),
    title: String(row.title),
    summary: String(row.summary),
    reason: String(row.reason ?? ''),
    status: normalizeDecisionStatus(row.status, 'active'),
    decidedAt: String(row.decided_at),
    supersededByDecisionId: (row.superseded_by_decision_id as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapGmailConnectionRow(row: Record<string, unknown>): GmailConnectionRecord {
  const rawStatus = String(row.status ?? 'error');
  const status: GmailConnectionStatus =
    rawStatus === 'connected' ||
    rawStatus === 'expired' ||
    rawStatus === 'revoked' ||
    rawStatus === 'error'
      ? rawStatus
      : 'error';
  return {
    id: String(row.id),
    telegramUserId: Number(row.telegram_user_id),
    googleSub: (row.google_sub as string | null) ?? null,
    email: String(row.email),
    displayName: (row.display_name as string | null) ?? null,
    scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [],
    encryptedRefreshToken: String(row.encrypted_refresh_token),
    tokenKeyVersion: Number(row.token_key_version ?? 1),
    status,
    connectedAt: String(row.connected_at),
    lastRefreshedAt: (row.last_refreshed_at as string | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
    updatedAt: String(row.updated_at),
  };
}

function mapGmailOAuthStateRow(row: Record<string, unknown>): GmailOAuthStateRecord {
  return {
    id: String(row.id),
    stateHash: String(row.state_hash),
    telegramUserId: Number(row.telegram_user_id),
    chatId: Number(row.chat_id),
    encryptedCodeVerifier: String(row.encrypted_code_verifier),
    redirectUri: String(row.redirect_uri),
    expiresAt: String(row.expires_at),
    consumedAt: (row.consumed_at as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

let cachedRepo: StorageRepository | null = null;
let cachedRepoKey = '';

export function getStorageRepository(config: AppConfig): StorageRepository {
  const hasSupabase = Boolean(config.supabaseUrl && config.supabaseServiceRoleKey);
  const repoKey = hasSupabase ? `supabase:${config.supabaseUrl}` : 'memory-fallback';

  if (cachedRepo && cachedRepoKey === repoKey) {
    return cachedRepo;
  }

  if (hasSupabase) {
    cachedRepo = new SupabaseStorageRepository(
      config.supabaseUrl,
      config.supabaseServiceRoleKey,
    );
    cachedRepoKey = repoKey;
    return cachedRepo;
  }

  if (config.nodeEnv === 'production') {
    log('error', 'supabase_credentials_missing_in_production');
  } else {
    log('warn', 'supabase_not_configured_using_memory_fallback');
  }
  cachedRepo = new InMemoryStorageRepository();
  cachedRepoKey = repoKey;
  return cachedRepo;
}

export function createInMemoryStorageForTests(): StorageRepository {
  return new InMemoryStorageRepository();
}

export function createSupabaseStorageForTests(client: SupabaseClient): StorageRepository {
  return new SupabaseStorageRepository('https://test.supabase.co', 'test-key', client);
}
