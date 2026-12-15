import { GoogleGenAI } from '@google/genai';
import type {
  GeminiFunctionTool,
  IntegrationContext,
  JarvisIntegration,
  TtsVoiceName,
} from '../types.ts';
import { log } from '../utils/logger.ts';

const GEMINI_REQUEST_TIMEOUT_MS = 45_000;
const TOOL_EXECUTION_TIMEOUT_MS = 25_000;
const WEB_RESEARCH_TIMEOUT_MS = 25_000;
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
        timeout: GEMINI_REQUEST_TIMEOUT_MS,
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    // Transcription (gemini-3.5-transcribe) and TTS (gemini-3.8-flash-lite-tts) require v1beta
    sharedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        timeout: GEMINI_REQUEST_TIMEOUT_MS,
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    cachedKey = apiKey;
  }
  return { ai: sharedAi, audioAi: sharedAudioAi };
}

export type GeminiErrorKind = 'QUOTA' | 'AUTH' | 'TIMEOUT' | 'UPSTREAM';

export class GeminiQuotaOrAuthError extends Error {
  readonly kind: GeminiErrorKind;

  constructor(message: string, kind: GeminiErrorKind) {
    super(message);
    this.kind = kind;
  }
}

function classifyGeminiError(error: unknown): GeminiQuotaOrAuthError {
  if (error instanceof GeminiQuotaOrAuthError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/timed out|timeout|AbortError|ETIMEDOUT/i.test(message)) {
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

async function runGeminiCall<T>(
  meta: { operation: string; model: string },
  fn: () => Promise<T>,
  timeoutMs: number = GEMINI_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let attempt = 0;
  const startedAt = Date.now();

  while (true) {
    try {
      return await withTimeout(fn, timeoutMs, meta.operation);
    } catch (error) {
      const classified = classifyGeminiError(error);
      const durationMs = Date.now() - startedAt;

      if (classified.kind === 'TIMEOUT') {
        log('error', 'gemini_request_timeout', {
          operation: meta.operation,
          model: meta.model,
          timeoutMs,
          durationMs,
          attempt,
        });
        throw classified;
      }

      if (classified.kind === 'AUTH' || classified.kind === 'QUOTA') {
        log('warn', 'gemini_non_retryable_error', {
          operation: meta.operation,
          model: meta.model,
          kind: classified.kind,
          durationMs,
          message: classified.message,
        });
        throw classified;
      }

      if (attempt >= MAX_TRANSIENT_RETRIES) {
        log('error', 'gemini_upstream_error', {
          operation: meta.operation,
          model: meta.model,
          durationMs,
          attempts: attempt + 1,
          message: classified.message,
        });
        throw classified;
      }

      const delayMs = 600 + Math.floor(Math.random() * 250);
      attempt += 1;
      log('warn', 'gemini_transient_retry', {
        operation: meta.operation,
        model: meta.model,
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
  const { ai, audioAi } = ensureClients();
  const base64Audio = audioBuffer.toString('base64');

  try {
    const interaction = await runGeminiCall(
      { operation: 'transcribe_audio', model: 'gemini-3.5-transcribe' },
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
              text: 'Transcribe this voice message accurately. Return only the spoken text.',
            },
          ],
          store: false,
        }),
    );

    const transcript = interaction.output_text?.trim();
    if (transcript) {
      return transcript;
    }
  } catch (err) {
    const classified = classifyGeminiError(err);
    if (classified.kind === 'AUTH' || classified.kind === 'QUOTA') {
      throw classified;
    }
    log('warn', 'transcribe_primary_fallback', {
      kind: classified.kind,
      reason: classified.message,
    });
  }

  // Multimodal fallback using gemini-4-hydrogen if transcribe model fails on an unusual codec
  const fallback = await runGeminiCall(
    { operation: 'transcribe_audio_fallback', model: 'gemini-4-hydrogen' },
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

  return (fallback.output_text ?? '').trim();
}

export async function synthesizeSpeechWithGemini(
  text: string,
  voice: TtsVoiceName = 'Charon',
): Promise<Buffer> {
  const { audioAi } = ensureClients();

  const interaction = await runGeminiCall(
    { operation: 'synthesize_speech', model: 'gemini-3.8-flash-lite-tts' },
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
                style: 'Calm, confident, composed personal assistant',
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
  return Buffer.from(base64Audio, 'base64');
}

export async function runGroundedWebResearch(query: string): Promise<{
  summary: string;
  sources: Array<{ title?: string; url: string }>;
}> {
  const { ai } = ensureClients();

  const interaction = await runGeminiCall(
    { operation: 'web_research', model: 'gemini-4-hydrogen' },
    () =>
      ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: `Research this query and provide a concise, factual summary in plain text (no Markdown formatting). Include dates where relevant:\n\n${query}`,
        tools: [{ type: 'google_search' }],
        generation_config: { thinking_level: 'low' },
        store: false,
      }),
    WEB_RESEARCH_TIMEOUT_MS,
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
    { operation: 'generate_reply_initial', model: 'gemini-4-hydrogen' },
    () =>
      ai.interactions.create({
        model: 'gemini-4-hydrogen',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        input: inputBlocks as any,
        system_instruction: fullSystemInstruction,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        tools: tools as any,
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
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const steps: Array<Record<string, unknown>> = currentInteraction.steps ?? [];
    const functionCalls = steps.filter((step) => step.type === 'function_call');
    if (functionCalls.length === 0) {
      break;
    }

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

    accumulatedTurnHistory.push(...resultSteps);

    currentInteraction = await runGeminiCall(
      { operation: `generate_reply_tool_round_${round + 1}`, model: 'gemini-4-hydrogen' },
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

  const finalText = (currentInteraction.output_text ?? '').trim();
  return {
    text:
      finalText ||
      'Understood. I completed the check, though I do not have anything further to add.',
    toolsUsed,
  };
}
