import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../config.ts';
import type {
  ConversationMessage,
  InputModality,
  JarvisUser,
  MemoryCategory,
  MessageRole,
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

function isMissingProjectKeyColumnError(message: string | undefined): boolean {
  return Boolean(message && /project_key/i.test(message) && /does not exist|schema cache/i.test(message));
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
