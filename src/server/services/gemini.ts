import { GoogleGenAI } from '@google/genai';
import type {
  GeminiFunctionTool,
  IntegrationContext,
  JarvisIntegration,
  TtsVoiceName,
} from '../types.ts';
import { log, logStageTiming } from '../utils/logger.ts';

export const GEMINI_GENERATION_TIMEOUT_MS = 32_000;
export const GEMINI_MULTIMODAL_TIMEOUT_MS = 40_000;
export const TRANSCRIPTION_TIMEOUT_MS = 20_000;
export const TTS_TIMEOUT_MS = 20_000;
export const TOOL_EXECUTION_TIMEOUT_MS = 20_000;
export const WEB_RESEARCH_TIMEOUT_MS = 20_000;
const MAX_TRANSIENT_RETRIES = 1;
const MAX_TOOL_ROUNDS = 2;

let sharedAi: GoogleGenAI | null = null;
let sharedAudioAi: GoogleGenAI | null = null;
let cachedKey = '';

function ensureClients(): { ai: GoogleGenAI; audioAi: GoogleGenAI } {
  const apiKey = (process.env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new GeminiQuotaOrAuthError(
      'GEMINI_API_KEY is not configured on the server.',
      'AUTH',
    );
  }
  if (!sharedAi || !sharedAudioAi || cachedKey !== apiKey) {
    sharedAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: GEMINI_MULTIMODAL_TIMEOUT_MS,
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    // Transcription (gemini-3.5-transcribe) and TTS (gemini-3.8-flash-lite-tts) require v1beta
    sharedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        timeout: TRANSCRIPTION_TIMEOUT_MS,
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    cachedKey = apiKey;
  }
  return { ai: sharedAi, audioAi: sharedAudioAi };
}

export type GeminiErrorKind =
  | 'QUOTA'
  | 'AUTH'
  | 'TIMEOUT'
  | 'AUDIO_UNSUPPORTED'
  | 'UPSTREAM';

export class GeminiQuotaOrAuthError extends Error {
  readonly kind: GeminiErrorKind;

  constructor(message: string, kind: GeminiErrorKind) {
    super(message);
    this.kind = kind;
  }
}

export function classifyGeminiError(
  error: unknown,
  context: 'general' | 'transcription' | 'tts' = 'general',
): GeminiQuotaOrAuthError {
  if (error instanceof GeminiQuotaOrAuthError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/timed out|timeout|AbortError|ETIMEDOUT/i.test(message)) {
    if (context === 'transcription') {
      return new GeminiQuotaOrAuthError(
        'Voice transcription took too long. Please try a shorter voice message or send text instead.',
        'TIMEOUT',
      );
    }
    if (context === 'tts') {
      return new GeminiQuotaOrAuthError(
        'Voice synthesis timed out before completing.',
        'TIMEOUT',
      );
    }
    return new GeminiQuotaOrAuthError(
      'The AI service took too long to respond. Please try again.',
      'TIMEOUT',
    );
  }
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(message)) {
    return new GeminiQuotaOrAuthError(
      'My AI quota limit has been reached. Please wait a moment and try again.',
      'QUOTA',
    );
  }
  if (/403|401|PERMISSION_DENIED|API_KEY_INVALID/i.test(message)) {
    return new GeminiQuotaOrAuthError(
      'Gemini API authentication failed. Please check GEMINI_API_KEY on the server.',
      'AUTH',
    );
  }
  if (
    context === 'transcription' &&
    /unsupported|invalid audio|corrupt|mime|decode|400|INVALID_ARGUMENT/i.test(message)
  ) {
    return new GeminiQuotaOrAuthError(
      'I could not process that audio format. Please send a standard Telegram voice note or text message.',
      'AUDIO_UNSUPPORTED',
    );
  }
  return new GeminiQuotaOrAuthError(
    `Gemini request failed: ${message}`,
    'UPSTREAM',
  );
}

export async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export interface RunGeminiCallOptions {
  operation: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  context?: 'general' | 'transcription' | 'tts';
}

export async function runGeminiCall<T>(
  options: RunGeminiCallOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? GEMINI_GENERATION_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? MAX_TRANSIENT_RETRIES;
  const errorContext = options.context ?? 'general';

  let attempt = 0;
  const startedAt = Date.now();

  while (true) {
    try {
      return await withTimeout(fn, timeoutMs, options.operation);
    } catch (error) {
      const classified = classifyGeminiError(error, errorContext);
      const durationMs = Date.now() - startedAt;

      if (classified.kind === 'TIMEOUT') {
        log('error', 'gemini_request_timeout', {
          operation: options.operation,
          model: options.model,
          timeoutMs,
          durationMs,
          attempt,
        });
        throw classified;
      }

      if (
        classified.kind === 'AUTH' ||
        classified.kind === 'QUOTA' ||
        classified.kind === 'AUDIO_UNSUPPORTED'
      ) {
        log('warn', 'gemini_non_retryable_error', {
          operation: options.operation,
          model: options.model,
          kind: classified.kind,
          durationMs,
          message: classified.message,
        });
        throw classified;
      }

      if (attempt >= maxRetries) {
        log('error', 'gemini_upstream_error', {
          operation: options.operation,
          model: options.model,
          durationMs,
          attempts: attempt + 1,
          message: classified.message,
        });
        throw classified;
      }

      const delayMs = 200;
      attempt += 1;
      log('warn', 'gemini_transient_retry', {
        operation: options.operation,
        model: options.model,
        attempt,
        delayMs,
        message: classified.message,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function transcribeAudioWithGemini(
  audioBuffer: Buffer,
  mimeType: string,
): Promise<string> {
  if (!audioBuffer || audioBuffer.byteLength === 0) {
    throw new GeminiQuotaOrAuthError(
      'That voice note arrived empty. Please send it again.',
      'AUDIO_UNSUPPORTED',
    );
  }

  const { ai, audioAi } = ensureClients();
  const base64Audio = audioBuffer.toString('base64');
  const startedAt = Date.now();

  try {
    const interaction = await runGeminiCall(
      {
        operation: 'transcribe_audio',
        model: 'gemini-3.5-transcribe',
        timeoutMs: TRANSCRIPTION_TIMEOUT_MS,
        maxRetries: 0,
        context: 'transcription',
      },
      () =>
        audioAi.interactions.create({
          model: 'gemini-3.5-transcribe',
          input: [
            {
              type: 'audio',
              data: base64Audio,
              mime_type: mimeType,
            },
            {
              type: 'text',
              text: 'Transcribe this voice message accurately. Return only the spoken words.',
            },
          ],
          store: false,
        }),
    );

    const transcript = (interaction.output_text ?? '').trim();
    logStageTiming('audio_transcription', Date.now() - startedAt, {
      model: 'gemini-3.5-transcribe',
      bytes: audioBuffer.byteLength,
      hasTranscript: Boolean(transcript),
    });
    return transcript;
  } catch (err) {
    const classified = classifyGeminiError(err, 'transcription');
    const elapsedMs = Date.now() - startedAt;

    // Never retry or fall back after a timeout, auth, quota, or unsupported audio error
    if (
      classified.kind === 'TIMEOUT' ||
      classified.kind === 'AUTH' ||
      classified.kind === 'QUOTA' ||
      classified.kind === 'AUDIO_UNSUPPORTED' ||
      elapsedMs > 8_000
    ) {
      throw classified;
    }

    log('warn', 'transcribe_primary_fallback', {
      kind: classified.kind,
      elapsedMs,
      reason: classified.message,
    });

    const remainingBudgetMs = Math.max(8_000, TRANSCRIPTION_TIMEOUT_MS - elapsedMs);
    const fallback = await runGeminiCall(
      {
        operation: 'transcribe_audio_fallback',
        model: 'gemini-4-hydrogen',
        timeoutMs: remainingBudgetMs,
        maxRetries: 0,
        context: 'transcription',
      },
      () =>
        ai.interactions.create({
          model: 'gemini-4-hydrogen',
          input: [
            {
              type: 'audio',
              data: base64Audio,
              mime_type: mimeType,
            },
            {
              type: 'text',
              text: 'Transcribe clearly what the speaker said in this voice message. Return only the spoken words.',
            },
          ],
          generation_config: { thinking_level: 'low' },
          store: false,
        }),
    );

    const transcript = (fallback.output_text ?? '').trim();
    logStageTiming('audio_transcription', Date.now() - startedAt, {
      model: 'gemini-4-hydrogen',
      bytes: audioBuffer.byteLength,
      fallback: true,
      hasTranscript: Boolean(transcript),
    });
    return transcript;
  }
}

export async function synthesizeSpeechWithGemini(
  text: string,
  voice: TtsVoiceName = 'Kore',
): Promise<Buffer> {
  const { audioAi } = ensureClients();
  const startedAt = Date.now();

  const interaction = await runGeminiCall(
    {
      operation: 'synthesize_speech',
      model: 'gemini-3.8-flash-lite-tts',
      timeoutMs: TTS_TIMEOUT_MS,
      maxRetries: 0,
      context: 'tts',
    },
    () =>
      audioAi.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text,
            annotations: [
              {
                type: 'speech_metadata',
                style:
                  'Natural, calm, warm, and conversational personal assistant with clear pacing and brief natural pauses',
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: 'en-US',
              voice,
            },
          ],
        },
        store: false,
      }),
  );

  const base64Audio = interaction.output_audio?.data;
  if (!base64Audio) {
    throw new GeminiQuotaOrAuthError('Gemini TTS returned no audio output.', 'UPSTREAM');
  }
  logStageTiming('tts_generation', Date.now() - startedAt, {
    model: 'gemini-3.8-flash-lite-tts',
    voice,
    chars: text.length,
  });
  return Buffer.from(base64Audio, 'base64');
}

export async function runGroundedWebResearch(query: string): Promise<{
  summary: string;
  sources: Array<{ title?: string; url: string }>;
}> {
  const { ai } = ensureClients();
  const startedAt = Date.now();

  const interaction = await runGeminiCall(
    {
      operation: 'web_research',
      model: 'gemini-4-hydrogen',
      timeoutMs: WEB_RESEARCH_TIMEOUT_MS,
      maxRetries: 0,
    },
    () =>
      ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: `Research this query and provide a concise, factual summary in plain text (no Markdown formatting). Include dates where relevant:\n\n${query}`,
        tools: [{ type: 'google_search' }],
        generation_config: { thinking_level: 'low' },
        store: false,
      }),
  );

  const sources: Array<{ title?: string; url: string }> = [];
  const seenUrls = new Set<string>();
  for (const step of interaction.steps ?? []) {
    if (step.type === 'model_output') {
      for (const block of step.content ?? []) {
        if (block.type === 'text') {
          for (const ann of block.annotations ?? []) {
            if (ann.type === 'url_citation' && ann.url && !seenUrls.has(ann.url)) {
              seenUrls.add(ann.url);
              sources.push({ title: ann.title, url: ann.url });
            }
          }
        }
      }
    }
  }

  logStageTiming('tool_execution', Date.now() - startedAt, {
    tool: 'web_research',
    sourceCount: sources.length,
  });

  return {
    summary: (interaction.output_text ?? 'No web results found.').trim(),
    sources: sources.slice(0, 5),
  };
}

export type MultimodalAttachment =
  | { kind: 'image'; mimeType: string; base64: string }
  | { kind: 'document'; mimeType: string; base64: string; fileName: string }
  | { kind: 'text_file'; fileName: string; textContent: string };

export interface GenerateJarvisReplyOptions {
  systemInstruction: string;
  historyTranscript: Array<{ role: 'user' | 'assistant'; content: string }>;
  userPrompt: string;
  attachment?: MultimodalAttachment;
  integrations: readonly JarvisIntegration[];
  integrationContext: IntegrationContext;
}

export async function generateJarvisReply(
  options: GenerateJarvisReplyOptions,
): Promise<{ text: string; toolsUsed: string[] }> {
  const { ai } = ensureClients();
  const startedAt = Date.now();
  const timeoutMs = options.attachment
    ? GEMINI_MULTIMODAL_TIMEOUT_MS
    : GEMINI_GENERATION_TIMEOUT_MS;

  const historyBlock =
    options.historyTranscript.length > 0
      ? [
          '',
          'Recent conversation history (oldest to newest):',
          ...options.historyTranscript.map(
            (turn) => `${turn.role === 'assistant' ? 'JARVIS' : 'User'}: ${turn.content}`,
          ),
        ].join('\n')
      : '';

  const fullSystemInstruction = `${options.systemInstruction}${historyBlock}`;

  const tools: GeminiFunctionTool[] = options.integrations.flatMap((i) => i.tools);
  const toolToIntegration = new Map<string, JarvisIntegration>();
  for (const integration of options.integrations) {
    for (const tool of integration.tools) {
      toolToIntegration.set(tool.name, integration);
    }
  }

  const inputBlocks: Array<Record<string, unknown>> = [];
  if (options.attachment) {
    if (options.attachment.kind === 'image') {
      inputBlocks.push({
        type: 'image',
        mime_type: options.attachment.mimeType,
        data: options.attachment.base64,
      });
    } else if (options.attachment.kind === 'document') {
      inputBlocks.push({
        type: 'document',
        mime_type: options.attachment.mimeType,
        data: options.attachment.base64,
      });
    } else if (options.attachment.kind === 'text_file') {
      inputBlocks.push({
        type: 'text',
        text: `Attached file (${options.attachment.fileName}):\n\n${options.attachment.textContent.slice(0, 24_000)}`,
      });
    }
  }

  inputBlocks.push({
    type: 'text',
    text: options.userPrompt,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let currentInteraction: any = await runGeminiCall(
    {
      operation: 'generate_reply_initial',
      model: 'gemini-4-hydrogen',
      timeoutMs,
      maxRetries: MAX_TRANSIENT_RETRIES,
    },
    () =>
      ai.interactions.create({
        model: 'gemini-4-hydrogen',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        input: inputBlocks as any,
        system_instruction: fullSystemInstruction,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ...(tools.length > 0 ? { tools: tools as any } : {}),
        generation_config: { thinking_level: 'low' },
        store: false,
      }),
  );

  const toolsUsed: string[] = [];
  const accumulatedTurnHistory: Array<Record<string, unknown>> = [
    { type: 'user_input', content: inputBlocks },
    ...(currentInteraction.steps ?? []),
  ];

  // Bounded function-calling loop (max 2 tool rounds)
  if (tools.length > 0) {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const steps: Array<Record<string, unknown>> = currentInteraction.steps ?? [];
      const functionCalls = steps.filter((step) => step.type === 'function_call');
      if (functionCalls.length === 0) {
        break;
      }

      const toolStageStart = Date.now();
      const resultSteps = await Promise.all(
        functionCalls.map(async (call) => {
          const name = String(call.name ?? '');
          const callId = String(call.id ?? '');
          const rawArgs = call.arguments;
          const args: Record<string, unknown> =
            rawArgs && typeof rawArgs === 'object'
              ? (rawArgs as Record<string, unknown>)
              : {};

          toolsUsed.push(name);
          const integration = toolToIntegration.get(name);
          let resultPayload: Record<string, unknown>;
          if (!integration) {
            resultPayload = { ok: false, error: `Unknown tool: ${name}` };
          } else {
            try {
              resultPayload = await withTimeout(
                () => integration.execute(name, args, options.integrationContext),
                TOOL_EXECUTION_TIMEOUT_MS,
                `tool:${name}`,
              );
            } catch (err) {
              const errMessage = err instanceof Error ? err.message : 'Tool execution failed.';
              log('warn', 'jarvis_tool_execution_failed', {
                tool: name,
                integration: integration.id,
                error: errMessage,
              });
              resultPayload = {
                ok: false,
                error: errMessage,
              };
            }
          }

          return {
            type: 'function_result',
            call_id: callId,
            name,
            result: JSON.stringify(resultPayload),
          };
        }),
      );

      logStageTiming('tool_execution', Date.now() - toolStageStart, {
        round: round + 1,
        toolCount: functionCalls.length,
      });

      accumulatedTurnHistory.push(...resultSteps);

      currentInteraction = await runGeminiCall(
        {
          operation: `generate_reply_tool_round_${round + 1}`,
          model: 'gemini-4-hydrogen',
          timeoutMs,
          maxRetries: 0,
        },
        () =>
          ai.interactions.create({
            model: 'gemini-4-hydrogen',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            input: accumulatedTurnHistory as any,
            system_instruction: fullSystemInstruction,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            tools: tools as any,
            generation_config: { thinking_level: 'low' },
            store: false,
          }),
      );

      accumulatedTurnHistory.push(...(currentInteraction.steps ?? []));
    }
  }

  logStageTiming('gemini_generation', Date.now() - startedAt, {
    model: 'gemini-4-hydrogen',
    toolsUsedCount: toolsUsed.length,
    toolCountAvailable: tools.length,
  });

  const finalText = (currentInteraction.output_text ?? '').trim();
  return {
    text:
      finalText ||
      'I finished checking on that, though I do not have anything further to add.',
    toolsUsed,
  };
}
