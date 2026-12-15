import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Bot,
  CheckCircle2,
  Link2,
  Mic,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';

interface HealthData {
  status: string;
  service: string;
  interface: string;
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

const TELEGRAM_COMMANDS = [
  { cmd: '/start', desc: 'Initialize JARVIS and view capabilities' },
  { cmd: '/voice auto', desc: 'Reply with voice to voice notes (default)' },
  { cmd: '/voice always', desc: 'Always respond with spoken Telegram voice' },
  { cmd: '/speak <prompt>', desc: 'Request a spoken audio response' },
  { cmd: '/memory', desc: 'Inspect stored long-term memories' },
  { cmd: '/reminders', desc: 'List pending reminders' },
  { cmd: '/reset', desc: 'Clear recent conversation history' },
];

export default function App() {
  const [health, setHealth] = useState<HealthData | null>(null);
  const [loadingHealth, setLoadingHealth] = useState<boolean>(true);
  const [healthError, setHealthError] = useState<string>('');

  const [baseUrl, setBaseUrl] = useState<string>(() => {
    if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
      return window.location.origin;
    }
    return '';
  });
  const [submittingWebhook, setSubmittingWebhook] = useState<boolean>(false);
  const [webhookMessage, setWebhookMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const loadHealth = useCallback(async () => {
    setLoadingHealth(true);
    setHealthError('');
    try {
      const res = await fetch('/api/health');
      if (!res.ok) {
        throw new Error(`Service returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as HealthData;
      setHealth(data);
    } catch (err) {
      setHealthError(
        err instanceof Error ? err.message : 'Unable to reach backend health endpoint.',
      );
    } finally {
      setLoadingHealth(false);
    }
  }, []);

  useEffect(() => {
    void loadHealth();
  }, [loadHealth]);

  async function handleWebhookSetup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setWebhookMessage(null);

    const trimmed = baseUrl.trim();
    if (!trimmed) {
      setWebhookMessage({
        type: 'error',
        text: 'Enter your public HTTPS deployment URL before registering the webhook.',
      });
      return;
    }

    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:') {
        setWebhookMessage({
          type: 'error',
          text: 'Webhook URL must use HTTPS.',
        });
        return;
      }
    } catch {
      setWebhookMessage({
        type: 'error',
        text: 'Enter a valid URL (for example, https://your-app.vercel.app).',
      });
      return;
    }

    setSubmittingWebhook(true);
    try {
      const res = await fetch('/api/telegram/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: trimmed }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        webhookUrl?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setWebhookMessage({
          type: 'error',
          text: data.error || 'Failed to register Telegram webhook.',
        });
        return;
      }
      setWebhookMessage({
        type: 'success',
        text: `Webhook registered at ${data.webhookUrl}`,
      });
    } catch (err) {
      setWebhookMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Network error during webhook setup.',
      });
    } finally {
      setSubmittingWebhook(false);
    }
  }

  const checklist = health
    ? [
        { label: 'Gemini API', ready: health.capabilities.geminiConfigured },
        { label: 'Telegram Bot Token', ready: health.capabilities.telegramBotConfigured },
        { label: 'Webhook Secret Verification', ready: health.capabilities.webhookSecretConfigured },
        { label: 'Authorized User Allowlist', ready: health.capabilities.allowedUserConfigured },
        { label: 'Supabase PostgreSQL', ready: health.capabilities.supabaseConfigured },
        { label: 'OGG/Opus Voice Transcoder', ready: health.capabilities.ffmpegAvailable },
      ]
    : [];

  return (
    <main className="min-h-screen bg-zinc-950 text-zinc-100 px-6 py-10">
      <div className="mx-auto max-w-4xl space-y-8">
        <header className="border-b border-zinc-800 pb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-2">
            <div className="flex items-center gap-2.5 text-amber-400">
              <Bot className="h-6 w-6" aria-hidden="true" />
              <span className="text-xs font-semibold uppercase tracking-widest">
                Telegram-Only Backend Service
              </span>
            </div>
            <h1 className="text-3xl font-semibold tracking-tight text-white">
              JARVIS AI Assistant
            </h1>
            <p className="text-sm text-zinc-400 max-w-xl">
              Personal voice and text assistant powered by Gemini and persistent PostgreSQL
              memory. All user interaction takes place exclusively inside Telegram.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadHealth()}
            disabled={loadingHealth}
            className="inline-flex items-center gap-2 self-start rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50 transition-colors"
          >
            <RefreshCw
              className={`h-4 w-4 ${loadingHealth ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh Readiness
          </button>
        </header>

        {healthError ? (
          <div
            role="alert"
            className="rounded-xl border border-red-900/60 bg-red-950/40 px-4 py-3 text-sm text-red-200"
          >
            {healthError}
          </div>
        ) : null}

        <div className="grid gap-6 md:grid-cols-2">
          <section
            aria-labelledby="readiness-heading"
            className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2
                id="readiness-heading"
                className="text-base font-semibold text-white flex items-center gap-2"
              >
                <ShieldCheck className="h-4 w-4 text-amber-400 shrink-0" aria-hidden="true" />
                Environment Readiness
              </h2>
              {health ? (
                <span className="text-xs text-zinc-400 whitespace-nowrap">
                  Storage:{' '}
                  <strong className="text-zinc-200">
                    {health.storageMode === 'supabase' ? 'Supabase' : 'Memory Fallback'}
                  </strong>
                </span>
              ) : null}
            </div>

            {loadingHealth && !health ? (
              <p className="text-sm text-zinc-400">Checking backend configuration...</p>
            ) : (
              <ul className="space-y-2.5">
                {checklist.map((item) => (
                  <li
                    key={item.label}
                    className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-3.5 py-2.5 text-sm"
                  >
                    <span className="text-zinc-200">{item.label}</span>
                    {item.ready ? (
                      <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 text-emerald-400 text-xs font-medium">
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                        Configured
                      </span>
                    ) : (
                      <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 text-zinc-400 text-xs font-medium">
                        <XCircle className="h-4 w-4" aria-hidden="true" />
                        Pending Env
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section
            aria-labelledby="webhook-heading"
            className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-5"
          >
            <h2
              id="webhook-heading"
              className="text-base font-semibold text-white flex items-center gap-2"
            >
              <Link2 className="h-4 w-4 text-amber-400" aria-hidden="true" />
              Telegram Webhook Setup
            </h2>
            <p className="text-sm text-zinc-400">
              Bind your Telegram bot to <code className="text-zinc-200">/api/telegram/webhook</code>{' '}
              using your server-side bot token and webhook secret.
            </p>
            <form onSubmit={(e) => void handleWebhookSetup(e)} className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="webhook-base-url"
                  className="block text-xs font-medium uppercase tracking-wider text-zinc-400"
                >
                  Public HTTPS Base URL
                </label>
                <input
                  id="webhook-base-url"
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://jarvis-assistant.vercel.app"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:border-amber-400 focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={submittingWebhook}
                className="w-full rounded-lg bg-amber-400 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 transition-colors"
              >
                {submittingWebhook ? 'Registering Webhook...' : 'Register Telegram Webhook'}
              </button>
            </form>

            {webhookMessage ? (
              <div
                role="status"
                className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                  webhookMessage.type === 'success'
                    ? 'border-emerald-800 bg-emerald-950/50 text-emerald-200'
                    : 'border-red-900 bg-red-950/50 text-red-200'
                }`}
              >
                {webhookMessage.text}
              </div>
            ) : null}
          </section>
        </div>

        <div className="grid gap-6 md:grid-cols-2">
          <section
            aria-labelledby="commands-heading"
            className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
          >
            <h2
              id="commands-heading"
              className="text-base font-semibold text-white flex items-center gap-2"
            >
              <Mic className="h-4 w-4 text-amber-400" aria-hidden="true" />
              Telegram Bot Commands
            </h2>
            <dl className="divide-y divide-zinc-800/80 text-sm">
              {TELEGRAM_COMMANDS.map((item) => (
                <div key={item.cmd} className="py-2.5 flex items-baseline justify-between gap-4">
                  <dt className="font-mono text-xs text-amber-300 shrink-0">{item.cmd}</dt>
                  <dd className="text-zinc-400 text-right">{item.desc}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section
            aria-labelledby="integrations-heading"
            className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6 space-y-4"
          >
            <h2
              id="integrations-heading"
              className="text-base font-semibold text-white flex items-center gap-2"
            >
              <Sparkles className="h-4 w-4 text-amber-400" aria-hidden="true" />
              Modular Integrations
            </h2>
            <ul className="space-y-3 text-sm">
              {(health?.integrations ?? []).map((integration) => (
                <li
                  key={integration.id}
                  className="rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-3 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-zinc-100">{integration.name}</span>
                    <span className="text-xs text-zinc-400">
                      {integration.status === 'active' ? 'Active' : 'Adapter Ready'}
                    </span>
                  </div>
                  <p className="text-xs text-zinc-400">{integration.description}</p>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </main>
  );
}
