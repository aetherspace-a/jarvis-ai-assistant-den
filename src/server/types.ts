export type VoiceMode = 'auto' | 'always' | 'text';
export type TtsVoiceName = 'Charon' | 'Fenrir' | 'Kore' | 'Puck' | 'Zephyr';

export type MessageRole = 'user' | 'assistant' | 'system';
export type InputModality = 'text' | 'voice' | 'audio' | 'file';

export type MemoryCategory =
  | 'preference'
  | 'fact'
  | 'project'
  | 'schedule'
  | 'contact'
  | 'decision'
  | 'important_date'
  | 'general';

export interface JarvisUser {
  telegramUserId: number;
  username?: string | null;
  firstName?: string | null;
  voiceMode: VoiceMode;
  preferredVoice: TtsVoiceName;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage {
  id: string;
  telegramUserId: number;
  chatId: number;
  role: MessageRole;
  inputType: InputModality;
  content: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface UserMemory {
  id: string;
  telegramUserId: number;
  category: MemoryCategory;
  memoryKey: string;
  projectKey?: string | null;
  content: string;
  importance: number;
  createdAt: string;
  updatedAt: string;
}

export type ReminderStatus = 'pending' | 'completed' | 'cancelled';

export interface ReminderRecord {
  id: string;
  telegramUserId: number;
  chatId: number;
  title: string;
  dueAt?: string | null;
  status: ReminderStatus;
  createdAt: string;
}

export type ProjectStatus = 'active' | 'paused' | 'completed' | 'archived';
export type ProjectPriority = 'low' | 'medium' | 'high' | 'critical';

export interface ProjectRecord {
  id: string;
  telegramUserId: number;
  projectKey: string;
  name: string;
  description: string;
  status: ProjectStatus;
  priority: ProjectPriority;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ProjectTaskStatus = 'todo' | 'in_progress' | 'blocked' | 'completed' | 'cancelled';

export interface ProjectTask {
  id: string;
  telegramUserId: number;
  projectKey: string;
  title: string;
  description: string;
  priority: ProjectPriority;
  status: ProjectTaskStatus;
  dueAt?: string | null;
  dependsOnTaskId?: string | null;
  reminderId?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProjectDecisionStatus = 'active' | 'superseded' | 'revised' | 'deprecated';

export interface ProjectDecision {
  id: string;
  telegramUserId: number;
  projectKey: string;
  decisionKey: string;
  title: string;
  summary: string;
  reason: string;
  status: ProjectDecisionStatus;
  decidedAt: string;
  supersededByDecisionId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectWorkspaceSnapshot {
  project: ProjectRecord;
  tasks: ProjectTask[];
  decisions: ProjectDecision[];
  memories: UserMemory[];
}

export type GmailConnectionStatus = 'connected' | 'expired' | 'revoked' | 'error';

export interface GmailConnectionRecord {
  id: string;
  telegramUserId: number;
  googleSub?: string | null;
  email: string;
  displayName?: string | null;
  scopes: string[];
  encryptedRefreshToken: string;
  tokenKeyVersion: number;
  status: GmailConnectionStatus;
  connectedAt: string;
  lastRefreshedAt?: string | null;
  lastError?: string | null;
  updatedAt: string;
}

export interface GmailOAuthStateRecord {
  id: string;
  stateHash: string;
  telegramUserId: number;
  chatId: number;
  encryptedCodeVerifier: string;
  redirectUri: string;
  expiresAt: string;
  consumedAt?: string | null;
  createdAt: string;
}

export interface GmailPublicStatus {
  configured: boolean;
  connected: boolean;
  status: 'not_configured' | 'disconnected' | GmailConnectionStatus;
  email: string | null;
  displayName: string | null;
  scopes: string[];
  connectedAt: string | null;
  lastRefreshedAt: string | null;
  lastError: string | null;
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel' | string;
}

export interface TelegramVoice {
  file_id: string;
  file_unique_id?: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramAudio {
  file_id: string;
  file_unique_id?: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
  file_name?: string;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  date: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  caption?: string;
  voice?: TelegramVoice;
  audio?: TelegramAudio;
  document?: TelegramDocument;
  photo?: TelegramPhotoSize[];
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
}

export interface ValidatedTelegramInput {
  updateId: number;
  messageId: number;
  chatId: number;
  chatType: string;
  userId: number;
  username?: string;
  firstName?: string;
  modality: InputModality;
  text?: string;
  caption?: string;
  fileId?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  durationSeconds?: number;
}

export interface IntegrationContext {
  telegramUserId: number;
  chatId: number;
}

export interface GeminiFunctionTool {
  type: 'function';
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface JarvisIntegration {
  id: string;
  name: string;
  description: string;
  status: 'active' | 'adapter_ready';
  tools: GeminiFunctionTool[];
  execute(
    toolName: string,
    args: Record<string, unknown>,
    context: IntegrationContext,
  ): Promise<Record<string, unknown>>;
}

export interface ServiceHealthResponse {
  status: 'ok';
  service: string;
  interface: 'telegram-only';
  storageMode: 'supabase' | 'memory-fallback';
  capabilities: {
    geminiConfigured: boolean;
    telegramBotConfigured: boolean;
    webhookSecretConfigured: boolean;
    allowedUserConfigured: boolean;
    supabaseConfigured: boolean;
    ffmpegAvailable: boolean;
  };
  integrations: Array<{
    id: string;
    name: string;
    description: string;
    status: 'active' | 'adapter_ready';
  }>;
  webhookEndpoint: string;
}
