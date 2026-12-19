-- JARVIS AI Assistant — Supabase PostgreSQL Schema
-- Run this SQL in your Supabase Project -> SQL Editor

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Authorized Telegram Users & Voice Preferences
CREATE TABLE IF NOT EXISTS public.users (
  telegram_user_id BIGINT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  voice_mode TEXT NOT NULL DEFAULT 'auto' CHECK (voice_mode IN ('auto', 'always', 'text')),
  preferred_voice TEXT NOT NULL DEFAULT 'Charon',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Persistent Conversation History
CREATE TABLE IF NOT EXISTS public.conversation_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  chat_id BIGINT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  input_type TEXT NOT NULL DEFAULT 'text' CHECK (input_type IN ('text', 'voice', 'audio', 'file')),
  content TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversation_messages_user_created
  ON public.conversation_messages (telegram_user_id, created_at DESC);

-- 3. Long-Term Structured User Memory
CREATE TABLE IF NOT EXISTS public.user_memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'general'
    CHECK (category IN ('preference', 'fact', 'project', 'schedule', 'contact', 'decision', 'important_date', 'general')),
  memory_key TEXT NOT NULL,
  project_key TEXT,
  content TEXT NOT NULL,
  importance SMALLINT NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (telegram_user_id, memory_key)
);

CREATE INDEX IF NOT EXISTS idx_user_memories_user_importance
  ON public.user_memories (telegram_user_id, importance DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_memories_user_project
  ON public.user_memories (telegram_user_id, project_key, updated_at DESC);

-- 4. Reminders (Built-in + Extensible Integration)
CREATE TABLE IF NOT EXISTS public.reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  chat_id BIGINT NOT NULL,
  title TEXT NOT NULL,
  due_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reminders_user_status
  ON public.reminders (telegram_user_id, status, created_at DESC);

-- 5. Future Integrations Task & Audit Queue (Gmail, Web Research, Automation)
CREATE TABLE IF NOT EXISTS public.integration_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  integration_name TEXT NOT NULL,
  action TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'completed', 'failed')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable Row Level Security (backend connects with SUPABASE_SERVICE_ROLE_KEY)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_tasks ENABLE ROW LEVEL SECURITY;

-- Module 2 Incremental Migration (safe to re-run on existing Supabase projects)
ALTER TABLE public.user_memories
  ADD COLUMN IF NOT EXISTS project_key TEXT;

ALTER TABLE public.user_memories
  DROP CONSTRAINT IF EXISTS user_memories_category_check;

ALTER TABLE public.user_memories
  ADD CONSTRAINT user_memories_category_check
  CHECK (category IN ('preference', 'fact', 'project', 'schedule', 'contact', 'decision', 'important_date', 'general'));

CREATE INDEX IF NOT EXISTS idx_user_memories_user_project
  ON public.user_memories (telegram_user_id, project_key, updated_at DESC);

-- =============================================================================
-- Module 3 Incremental Migration: Project Workspaces (safe to re-run)
-- =============================================================================

-- 6. Persistent Project Workspaces
CREATE TABLE IF NOT EXISTS public.projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  project_key TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'completed', 'archived')),
  priority TEXT NOT NULL DEFAULT 'medium'
    CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (telegram_user_id, project_key)
);

CREATE INDEX IF NOT EXISTS idx_projects_user_status
  ON public.projects (telegram_user_id, status, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_user_single_active
  ON public.projects (telegram_user_id)
  WHERE is_active = TRUE;

-- 7. Project Tasks (with optional task dependency and reminder link)
CREATE TABLE IF NOT EXISTS public.project_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  project_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'medium'
    CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'todo'
    CHECK (status IN ('todo', 'in_progress', 'blocked', 'completed', 'cancelled')),
  due_at TIMESTAMPTZ,
  depends_on_task_id UUID REFERENCES public.project_tasks(id) ON DELETE SET NULL,
  reminder_id UUID REFERENCES public.reminders(id) ON DELETE SET NULL,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (telegram_user_id, project_key)
    REFERENCES public.projects(telegram_user_id, project_key)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_project_tasks_user_project_status
  ON public.project_tasks (telegram_user_id, project_key, status, due_at ASC NULLS LAST);

-- 8. Project Decisions (with status and superseding tracking)
CREATE TABLE IF NOT EXISTS public.project_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  project_key TEXT NOT NULL,
  decision_key TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'superseded', 'revised', 'deprecated')),
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  superseded_by_decision_id UUID REFERENCES public.project_decisions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (telegram_user_id, project_key)
    REFERENCES public.projects(telegram_user_id, project_key)
    ON DELETE CASCADE,
  UNIQUE (telegram_user_id, project_key, decision_key)
);

CREATE INDEX IF NOT EXISTS idx_project_decisions_user_project_status
  ON public.project_decisions (telegram_user_id, project_key, status, decided_at DESC);

-- Enable Row Level Security (backend connects with SUPABASE_SERVICE_ROLE_KEY)
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_decisions ENABLE ROW LEVEL SECURITY;

-- =============================================================================
-- Module 4 Incremental Migration: Gmail OAuth 2.0 Foundation (safe to re-run)
-- =============================================================================

-- 9. Gmail OAuth Connections (stores AES-256-GCM encrypted refresh tokens only; no access tokens persisted)
CREATE TABLE IF NOT EXISTS public.gmail_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id BIGINT NOT NULL UNIQUE REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  google_sub TEXT,
  email TEXT NOT NULL,
  display_name TEXT,
  scopes TEXT[] NOT NULL DEFAULT '{}'::text[],
  encrypted_refresh_token TEXT NOT NULL,
  token_key_version SMALLINT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'connected'
    CHECK (status IN ('connected', 'expired', 'revoked', 'error')),
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_refreshed_at TIMESTAMPTZ,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gmail_connections_status
  ON public.gmail_connections (status, updated_at DESC);

-- 10. Short-Lived Single-Use Gmail OAuth States (stores SHA-256 state hash + encrypted PKCE verifier)
CREATE TABLE IF NOT EXISTS public.gmail_oauth_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash TEXT NOT NULL UNIQUE,
  telegram_user_id BIGINT NOT NULL REFERENCES public.users(telegram_user_id) ON DELETE CASCADE,
  chat_id BIGINT NOT NULL,
  encrypted_code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gmail_oauth_states_user_expires
  ON public.gmail_oauth_states (telegram_user_id, expires_at DESC);

-- Enable Row Level Security (backend connects with SUPABASE_SERVICE_ROLE_KEY)
ALTER TABLE public.gmail_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gmail_oauth_states ENABLE ROW LEVEL SECURITY;

