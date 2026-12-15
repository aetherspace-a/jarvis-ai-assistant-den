# JARVIS AI Assistant

A Telegram-first personal AI assistant powered by the Google Gemini API and persistent Supabase PostgreSQL memory. Telegram is the exclusive user-facing interface—users interact via text, voice notes, images, and documents, and receive intelligent text or spoken voice responses.

## Key Features

- **Telegram-First Voice & Text Assistant**: Processes incoming Telegram text, voice messages (`.oga`/`.ogg`, `.mp3`, `.wav`), images, and documents via webhooks.
- **Spoken Voice Replies**: Transcribes incoming audio with Gemini (`gemini-3.5-transcribe`) and synthesizes natural spoken responses (`gemini-3.8-flash-lite-tts` with `Kore` voice), automatically transcoding WAV to Telegram-native OGG/Opus (`sendVoice`) when `ffmpeg` is available or falling back cleanly to `sendAudio`.
- **Persistent Memory & History**: Stores user preferences, conversation history, long-term memories, reminders, and integration audit tasks in Supabase PostgreSQL.
- **Security Hardening**:
  - Timing-safe `X-Telegram-Bot-Api-Secret-Token` webhook verification.
  - Strict private-chat + authorized Telegram user ID allowlist (`TELEGRAM_ALLOWED_USER_ID`).
  - Update deduplication (`update_id`) and sliding-window per-user rate limiting.
  - Server-only secrets (never exposed to browser bundles).
- **Modular Integrations**: Built-in active tools for Memory (`save_memory`, `forget_memory`), Reminders (`create_reminder`, `list_reminders`, `complete_reminder`), Web Research (`google_search` grounding), and File/Image Analysis, plus ready-to-connect adapters for Gmail and Computer Automation.

## Project Structure

```text
├── api/index.ts                       # Vercel serverless Express adapter
├── server.ts                          # Node/Express server entrypoint (port 3000)
├── supabase/schema.sql                # Supabase PostgreSQL tables, indexes & RLS
├── vercel.json                        # Vercel /api/* rewrite configuration
├── src/
│   ├── App.tsx                        # Minimal service readiness & webhook setup page
│   └── server/
│       ├── app.ts                     # Express routes (/api/health, /api/telegram/*)
│       ├── config.ts                  # Server-side environment configuration
│       ├── types.ts                   # Shared TypeScript domain interfaces
│       ├── integrations/registry.ts   # Modular Gemini function-calling integrations
│       ├── services/
│       │   ├── audio.ts               # MIME mapping, WAV parser, OGG/Opus transcoder
│       │   ├── database.ts            # Supabase PostgreSQL + in-memory fallback
│       │   ├── gemini.ts              # @google/genai Interactions API client
│       │   ├── jarvis.ts              # End-to-end Telegram message orchestrator
│       │   ├── memory.ts              # Command parser & prompt memory assembly
│       │   └── telegram.ts            # Telegram Bot API client
│       └── utils/
│           ├── logger.ts              # Secret-redacting structured logger
│           └── security.ts            # Webhook verification, allowlist, rate limiter
```

## Setup Guide

### 1. Create Your Telegram Bot
1. Message `@BotFather` on Telegram and run `/newbot`.
2. Copy the **Bot Token** (`TELEGRAM_BOT_TOKEN`).
3. Find your numeric Telegram user ID via `@userinfobot` (`TELEGRAM_ALLOWED_USER_ID`).
4. Generate a random webhook secret string (`openssl rand -hex 32`) for `TELEGRAM_WEBHOOK_SECRET`.

### 2. Provision Supabase PostgreSQL (Free Tier)
1. Create a free project at [supabase.com](https://supabase.com).
2. Open **SQL Editor** in the Supabase dashboard and run the contents of `supabase/schema.sql`.
3. Copy your **Project URL** (`SUPABASE_URL`) and **Service Role Key** (`SUPABASE_SERVICE_ROLE_KEY`) from **Project Settings -> API**.

### 3. Configure Environment Variables
Copy `.env.example` to `.env` and fill in your server-side secrets:

```bash
cp .env.example .env
```

Required variables:
- `GEMINI_API_KEY`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `TELEGRAM_ALLOWED_USER_ID`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `APP_URL` (your public HTTPS URL in production)

Optional tuning variables:
- `GEMINI_CHAT_MODEL=gemini-3.5-flash-lite` (primary conversation and tool-routing model)
- `JARVIS_TTS_VOICE=Kore` (default spoken voice)

### 4. Local Development

```bash
npm install
npm test
npm run dev
```

To test Telegram webhooks locally, expose port `3000` with an HTTPS tunnel (e.g. Cloudflare Tunnel or ngrok), set `APP_URL` to the tunnel URL, and register the webhook via `POST /api/telegram/setup` or the service setup page.

### 5. GitHub & Vercel Deployment (Free Tier)
1. Push the repository to GitHub (`.gitignore` excludes `.env*` files so secrets are never committed):
   ```bash
   git init
   git add .
   git commit -m "Initial JARVIS AI Assistant"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
2. Import the GitHub repository in [vercel.com](https://vercel.com).
3. Add all environment variables from `.env.example` in **Vercel Project -> Settings -> Environment Variables** (with `APP_URL` set to your `https://<project>.vercel.app` URL).
4. Deploy, then visit `https://<project>.vercel.app` once to click **Register Telegram Webhook** (or send `POST /api/telegram/setup`).

## Telegram Commands
- `/start` — Greet JARVIS and show available commands
- `/voice auto` — Reply with voice notes when you send voice notes (default)
- `/voice always` — Reply with spoken audio to all messages
- `/voice text` — Reply with text only
- `/speak <prompt>` — Force a spoken voice reply for one prompt
- `/memory` — Inspect stored long-term memories
- `/reminders` — List pending reminders
- `/reset` — Clear recent conversation history while keeping long-term memory
- `/status` — Check storage mode, voice preference, and active integrations
