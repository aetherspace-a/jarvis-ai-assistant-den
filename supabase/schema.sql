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
