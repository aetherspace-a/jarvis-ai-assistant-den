import { GoogleGenAI } from '@google/genai';
import type {
  GeminiFunctionTool,
  IntegrationContext,
  JarvisIntegration,
  TtsVoiceName,
} from '../types.ts';
import { log } from '../utils/logger.ts';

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
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    // Transcription (gemini-3.5-transcribe) and TTS (gemini-3.8-flash-lite-tts) require v1beta
    sharedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedKey = apiKey;
  }
  return { ai: sharedAi, audioAi: sharedAudioAi };
}

export class GeminiQuotaOrAuthError extends Error {
  readonly kind: 'QUOTA' | 'AUTH' | 'UPSTREAM';

  constructor(message: string, kind: 'QUOTA' | 'AUTH' | 'UPSTREAM') {
    super(message);
    this.kind = kind;
  }
}

function classifyGeminiError(error: unknown): GeminiQuotaOrAuthError {
  if (error instanceof GeminiQuotaOrAuthError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(message)) {
    return new GeminiQuotaOrAuthError(
      'Gemini API free-tier rate or quota limit reached. Please wait a moment and try again.',
      'QUOTA',
    );
  }
  if (/403|401|PERMISSION_DENIED|API_KEY_INVALID/i.test(message)) {
    return new GeminiQuotaOrAuthError(
      'Gemini API authentication failed. Please verify GEMINI_API_KEY in server secrets.',
      'AUTH',
    );
  }
  return new GeminiQuotaOrAuthError(
    `Gemini request failed: ${message}`,
    'UPSTREAM',
  );
}

async function withRetry<T>(operation: () => Promise<T>, maxRetries: number = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      const classified = classifyGeminiError(error);
      if (classified.kind === 'AUTH' || classified.kind === 'QUOTA' || attempt >= maxRetries) {
        throw classified;
      }
      const delayMs = 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
      attempt += 1;
      log('warn', 'gemini_transient_retry', { attempt, delayMs });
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
    const interaction = await withRetry(() =>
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
    log('warn', 'transcribe_primary_fallback', { reason: classified.message });
  }

  // Multimodal fallback using gemini-4-hydrogen if transcribe model fails on an unusual codec
  const fallback = await withRetry(() =>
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
          text: 'Transcribe or summarize clearly what the speaker said in this voice message. Return only the spoken words.',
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

  const interaction = await withRetry(() =>
    audioAi.interactions.create({
      model: 'gemini-3.8-flash-lite-tts',
      input: [
        {
          type: 'text',
          text,
          annotations: [
            {
              type: 'speech_metadata',
              style: 'Warm, articulate, composed personal assistant',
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

  const interaction = await withRetry(() =>
    ai.interactions.create({
      model: 'gemini-4-hydrogen',
      input: `Research this query thoroughly and provide a concise, factual briefing with dates where relevant:\n\n${query}`,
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
  let currentInteraction: any = await withRetry(() =>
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

  // Bounded function-calling loop (max 3 tool rounds to protect free-tier quota & latency)
  for (let round = 0; round < 3; round += 1) {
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
          resultPayload = { error: `Unknown tool: ${name}` };
        } else {
          try {
            resultPayload = await integration.execute(
              name,
              args,
              options.integrationContext,
            );
          } catch (err) {
            resultPayload = {
              error: err instanceof Error ? err.message : 'Tool execution failed.',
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

    currentInteraction = await withRetry(() =>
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
      'I processed your request, though I did not generate a text response. How else may I assist you?',
    toolsUsed,
  };
}
