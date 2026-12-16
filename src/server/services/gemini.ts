import { GoogleGenAI } from '@google/genai';
import { resolveGeminiChatModel } from '../config.ts';
import type {
  GeminiFunctionTool,
  IntegrationContext,
  JarvisIntegration,
  TtsVoiceName,
} from '../types.ts';
import { log, logStageTiming } from '../utils/logger.ts';

export const GEMINI_GENERATION_TIMEOUT_MS = 25_000;
export const GEMINI_MULTIMODAL_TIMEOUT_MS = 35_000;
export const TRANSCRIPTION_TIMEOUT_MS = 20_000;
export const TTS_TIMEOUT_MS = 20_000;
export const TOOL_EXECUTION_TIMEOUT_MS = 18_000;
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
      vertexai: false,
      httpOptions: {
        timeout: GEMINI_MULTIMODAL_TIMEOUT_MS,
        headers: { 'User-Agent': 'aistudio-build' },
        retryOptions: { attempts: 1 },
      },
    });
    // Transcription (gemini-3.5-transcribe) and TTS (gemini-3.8-flash-lite-tts) require v1beta
    sharedAudioAi = new GoogleGenAI({
      apiKey,
      vertexai: false,
      apiVersion: 'v1beta',
      httpOptions: {
        timeout: TRANSCRIPTION_TIMEOUT_MS,
        headers: { 'User-Agent': 'aistudio-build' },
        retryOptions: { attempts: 1 },
      },
    });
    cachedKey = apiKey;
  }
  return { ai: sharedAi, audioAi: sharedAudioAi };
}

export interface GeminiClientDiagnostics {
  endpoint: string;
  apiVersion: string;
  audioApiVersion: string;
  vertexAiEnabled: boolean;
  apiKeyConfigured: boolean;
  apiKeySource: 'process.env.GEMINI_API_KEY' | 'missing';
  conflictingEnvVars: {
    googleApiKeySet: boolean;
    googleGenaiUseVertexAiSet: boolean;
    googleGenaiUseEnterpriseSet: boolean;
    googleGeminiBaseUrlSet: boolean;
    googleVertexBaseUrlSet: boolean;
    proxyEnvSet: boolean;
  };
  customFetchConfigured: boolean;
  sdkRetryAttemptsConfigured: number;
  interactionsMaxRetriesConfigured: number;
  defaultHttpTimeoutMs: number;
}

interface InternalApiClientView {
  apiClient?: {
    getBaseUrl?: () => string;
    getApiVersion?: () => string;
    isVertexAI?: () => boolean;
    getCustomBaseUrl?: () => string | undefined;
    clientOptions?: {
      httpOptions?: {
        fetch?: unknown;
        timeout?: number;
        retryOptions?: { attempts?: number };
      };
    };
  };
}

export function getGeminiClientDiagnostics(): GeminiClientDiagnostics {
  const apiKey = (process.env.GEMINI_API_KEY ?? '').trim();
  const googleApiKeySet = Boolean((process.env.GOOGLE_API_KEY ?? '').trim());
  const googleGenaiUseVertexAiSet = Boolean((process.env.GOOGLE_GENAI_USE_VERTEXAI ?? '').trim());
  const googleGenaiUseEnterpriseSet = Boolean(
    (process.env.GOOGLE_GENAI_USE_ENTERPRISE ?? '').trim(),
  );
  const googleGeminiBaseUrlSet = Boolean((process.env.GOOGLE_GEMINI_BASE_URL ?? '').trim());
  const googleVertexBaseUrlSet = Boolean((process.env.GOOGLE_VERTEX_BASE_URL ?? '').trim());
  const proxyEnvSet = Boolean(
    process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      process.env.https_proxy ||
      process.env.http_proxy,
  );

  if (!apiKey) {
    return {
      endpoint: 'https://generativelanguage.googleapis.com/',
      apiVersion: 'v1beta',
      audioApiVersion: 'v1beta',
      vertexAiEnabled: false,
      apiKeyConfigured: false,
      apiKeySource: 'missing',
      conflictingEnvVars: {
        googleApiKeySet,
        googleGenaiUseVertexAiSet,
        googleGenaiUseEnterpriseSet,
        googleGeminiBaseUrlSet,
        googleVertexBaseUrlSet,
        proxyEnvSet,
      },
      customFetchConfigured: false,
      sdkRetryAttemptsConfigured: 1,
      interactionsMaxRetriesConfigured: 0,
      defaultHttpTimeoutMs: GEMINI_MULTIMODAL_TIMEOUT_MS,
    };
  }

  const { ai, audioAi } = ensureClients();
  const mainView = ai as unknown as InternalApiClientView;
  const audioView = audioAi as unknown as InternalApiClientView;
  const mainClient = mainView.apiClient;
  const audioClient = audioView.apiClient;

  return {
    endpoint: mainClient?.getBaseUrl?.() ?? 'https://generativelanguage.googleapis.com/',
    apiVersion: mainClient?.getApiVersion?.() ?? 'v1beta',
    audioApiVersion: audioClient?.getApiVersion?.() ?? 'v1beta',
    vertexAiEnabled: mainClient?.isVertexAI?.() ?? false,
    apiKeyConfigured: true,
    apiKeySource: 'process.env.GEMINI_API_KEY',
    conflictingEnvVars: {
      googleApiKeySet,
      googleGenaiUseVertexAiSet,
      googleGenaiUseEnterpriseSet,
      googleGeminiBaseUrlSet,
      googleVertexBaseUrlSet,
      proxyEnvSet,
    },
    customFetchConfigured: Boolean(mainClient?.clientOptions?.httpOptions?.fetch),
    sdkRetryAttemptsConfigured:
      mainClient?.clientOptions?.httpOptions?.retryOptions?.attempts ?? 1,
    interactionsMaxRetriesConfigured: 0,
    defaultHttpTimeoutMs:
      mainClient?.clientOptions?.httpOptions?.timeout ?? GEMINI_MULTIMODAL_TIMEOUT_MS,
  };
}

export function getProductionGeminiAiClient(): GoogleGenAI {
  return ensureClients().ai;
}

export function resolveGenerationConfigForModel(model: string): {
  thinking_level: 'minimal' | 'low';
} {
  if (model === 'gemini-3.5-flash-lite') {
    return { thinking_level: 'minimal' };
  }
  return { thinking_level: 'low' };
}

export type GeminiErrorKind =
  | 'QUOTA'
  | 'AUTH'
  | 'TIMEOUT'
  | 'AUDIO_UNSUPPORTED'
  | 'UPSTREAM';

export type GeminiDiagnosticErrorCategory =
  | 'CLIENT_TIMEOUT'
  | 'NETWORK_TIMEOUT'
  | 'HTTP_429_QUOTA'
  | 'HTTP_403_AUTH'
  | 'HTTP_400_INVALID_REQUEST'
  | 'HTTP_5XX_SERVER'
  | 'UNKNOWN';

export interface GeminiDiagnosticErrorDetails {
  category: GeminiDiagnosticErrorCategory;
  httpStatus: number | null;
  googleErrorCode: string | number | null;
  sanitizedMessage: string;
}

export function sanitizeDiagnosticMessage(rawMessage: string): string {
  return rawMessage
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9\-_]+/g, '[REDACTED_SECRET]')
    .slice(0, 600);
}

interface RawGeminiErrorLike {
  name?: unknown;
  message?: unknown;
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  body?: unknown;
  error?: unknown;
  cause?: unknown;
}

function extractNestedErrorFields(error: unknown): {
  httpStatus: number | null;
  googleErrorCode: string | number | null;
  rawMessage: string;
  errorName: string;
  causeCode: string | null;
} {
  const errObj =
    error && typeof error === 'object' ? (error as RawGeminiErrorLike) : undefined;
  const errorName =
    typeof errObj?.name === 'string'
      ? errObj.name
      : error instanceof Error
        ? error.name
        : 'Error';
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error);

  let httpStatus: number | null = null;
  if (typeof errObj?.status === 'number' && Number.isFinite(errObj.status)) {
    httpStatus = errObj.status;
  } else if (typeof errObj?.statusCode === 'number' && Number.isFinite(errObj.statusCode)) {
    httpStatus = errObj.statusCode;
  }

  let googleErrorCode: string | number | null = null;
  const inspectPayload = (payload: unknown): void => {
    if (!payload || typeof payload !== 'object') {
      return;
    }
    const obj = payload as Record<string, unknown>;
    const inner =
      obj.error && typeof obj.error === 'object'
        ? (obj.error as Record<string, unknown>)
        : obj;
    if (httpStatus === null && typeof inner.code === 'number' && inner.code >= 400) {
      httpStatus = inner.code;
    }
    if (typeof inner.status === 'string' && inner.status.trim()) {
      googleErrorCode = inner.status.trim();
    } else if (
      googleErrorCode === null &&
      (typeof inner.code === 'string' || typeof inner.code === 'number')
    ) {
      googleErrorCode = inner.code;
    }
  };

  inspectPayload(errObj?.error);
  if (typeof errObj?.body === 'string' && errObj.body.trim().startsWith('{')) {
    try {
      inspectPayload(JSON.parse(errObj.body));
    } catch {
      // Ignore malformed JSON body
    }
  }
  if (httpStatus === null) {
    const statusMatch = rawMessage.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
    if (statusMatch) {
      httpStatus = Number(statusMatch[1]);
    }
  }
  if (googleErrorCode === null) {
    const codeMatch = rawMessage.match(
      /\b(RESOURCE_EXHAUSTED|PERMISSION_DENIED|API_KEY_INVALID|INVALID_ARGUMENT|UNAUTHENTICATED|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL)\b/,
    );
    if (codeMatch) {
      googleErrorCode = codeMatch[1];
    } else if (typeof errObj?.code === 'string' || typeof errObj?.code === 'number') {
      googleErrorCode = errObj.code;
    }
  }

  let causeCode: string | null = null;
  if (errObj?.cause && typeof errObj.cause === 'object') {
    const cause = errObj.cause as Record<string, unknown>;
    if (typeof cause.code === 'string') {
      causeCode = cause.code;
    }
  }

  return { httpStatus, googleErrorCode, rawMessage, errorName, causeCode };
}

export function parseGeminiDiagnosticError(error: unknown): GeminiDiagnosticErrorDetails {
  const { httpStatus, googleErrorCode, rawMessage, errorName, causeCode } =
    extractNestedErrorFields(error);
  const sanitizedMessage = sanitizeDiagnosticMessage(rawMessage);
  const combined = `${errorName} ${causeCode ?? ''} ${googleErrorCode ?? ''} ${rawMessage}`;

  if (
    /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|socket hang up|APIConnectionError|ConnectionError|fetch failed/i.test(
      combined,
    )
  ) {
    return {
      category: 'NETWORK_TIMEOUT',
      httpStatus,
      googleErrorCode: googleErrorCode ?? causeCode,
      sanitizedMessage,
    };
  }

  if (
    /Client diagnostic timeout|timed out|AbortError|APIUserAbortError|RequestTimeoutError|APIConnectionTimeoutError|ContinuationTimeoutError/i.test(
      combined,
    )
  ) {
    return {
      category: 'CLIENT_TIMEOUT',
      httpStatus,
      googleErrorCode,
      sanitizedMessage,
    };
  }

  if (httpStatus === 429 || /RESOURCE_EXHAUSTED|RateLimitError|quota/i.test(combined)) {
    return {
      category: 'HTTP_429_QUOTA',
      httpStatus: httpStatus ?? 429,
      googleErrorCode: googleErrorCode ?? 'RESOURCE_EXHAUSTED',
      sanitizedMessage,
    };
  }

  if (
    httpStatus === 403 ||
    httpStatus === 401 ||
    /PERMISSION_DENIED|API_KEY_INVALID|UNAUTHENTICATED|PermissionDeniedError|AuthenticationError/i.test(
      combined,
    )
  ) {
    return {
      category: 'HTTP_403_AUTH',
      httpStatus: httpStatus ?? 403,
      googleErrorCode,
      sanitizedMessage,
    };
  }

  if (httpStatus === 400 || /INVALID_ARGUMENT|BadRequestError/i.test(combined)) {
    return {
      category: 'HTTP_400_INVALID_REQUEST',
      httpStatus: httpStatus ?? 400,
      googleErrorCode: googleErrorCode ?? 'INVALID_ARGUMENT',
      sanitizedMessage,
    };
  }

  if (
    (httpStatus !== null && httpStatus >= 500 && httpStatus < 600) ||
    /InternalServerError|UNAVAILABLE|\b(500|502|503|504)\b/i.test(combined)
  ) {
    return {
      category: 'HTTP_5XX_SERVER',
      httpStatus,
      googleErrorCode,
      sanitizedMessage,
    };
  }

  return {
    category: 'UNKNOWN',
    httpStatus,
    googleErrorCode,
    sanitizedMessage,
  };
}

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
  const parsed = parseGeminiDiagnosticError(error);
  if (
    parsed.category === 'CLIENT_TIMEOUT' ||
    (parsed.category === 'NETWORK_TIMEOUT' &&
      /ETIMEDOUT|TIMEOUT/i.test(`${parsed.googleErrorCode ?? ''} ${parsed.sanitizedMessage}`))
  ) {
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
  if (parsed.category === 'HTTP_429_QUOTA') {
    return new GeminiQuotaOrAuthError(
      'My AI quota limit has been reached. Please wait a moment and try again.',
      'QUOTA',
    );
  }
  if (parsed.category === 'HTTP_403_AUTH') {
    return new GeminiQuotaOrAuthError(
      'Gemini API authentication failed. Please check GEMINI_API_KEY on the server.',
      'AUTH',
    );
  }
  if (
    context === 'transcription' &&
    (parsed.category === 'HTTP_400_INVALID_REQUEST' ||
      /unsupported|invalid audio|corrupt|mime|decode/i.test(parsed.sanitizedMessage))
  ) {
    return new GeminiQuotaOrAuthError(
      'I could not process that audio format. Please send a standard Telegram voice note or text message.',
      'AUDIO_UNSUPPORTED',
    );
  }
  return new GeminiQuotaOrAuthError(
    `Gemini request failed: ${parsed.sanitizedMessage}`,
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

export interface GeminiCallExecutionContext {
  remainingBudgetMs: number;
  signal: AbortSignal;
}

export async function runGeminiCall<T>(
  options: RunGeminiCallOptions,
  fn: (ctx: GeminiCallExecutionContext) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? GEMINI_GENERATION_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? MAX_TRANSIENT_RETRIES;
  const errorContext = options.context ?? 'general';

  let attempt = 0;
  const startedAt = Date.now();

  while (true) {
    const elapsedMs = Date.now() - startedAt;
    const remainingBudgetMs = timeoutMs - elapsedMs;
    if (remainingBudgetMs <= 0) {
      const timeoutError = classifyGeminiError(
        new Error(`${options.operation} timed out after ${timeoutMs}ms`),
        errorContext,
      );
      log('error', 'gemini_request_timeout', {
        operation: options.operation,
        model: options.model,
        timeoutMs,
        durationMs: elapsedMs,
        attempt,
      });
      throw timeoutError;
    }

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fn({ remainingBudgetMs, signal: controller.signal }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort(new Error(`${options.operation} timed out after ${timeoutMs}ms`));
            reject(new Error(`${options.operation} timed out after ${remainingBudgetMs}ms`));
          }, remainingBudgetMs);
        }),
      ]);
    } catch (error) {
      const parsed = parseGeminiDiagnosticError(error);
      const classified = classifyGeminiError(error, errorContext);
      const durationMs = Date.now() - startedAt;

      if (classified.kind === 'TIMEOUT') {
        log('error', 'gemini_request_timeout', {
          operation: options.operation,
          model: options.model,
          timeoutMs,
          durationMs,
          attempt,
          errorCategory: parsed.category,
          httpStatus: parsed.httpStatus,
          googleErrorCode: parsed.googleErrorCode,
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
          errorCategory: parsed.category,
          httpStatus: parsed.httpStatus,
          googleErrorCode: parsed.googleErrorCode,
          durationMs,
          message: classified.message,
        });
        throw classified;
      }

      const remainingAfterError = timeoutMs - durationMs;
      if (attempt >= maxRetries || remainingAfterError < 2_000) {
        log('error', 'gemini_upstream_error', {
          operation: options.operation,
          model: options.model,
          errorCategory: parsed.category,
          httpStatus: parsed.httpStatus,
          googleErrorCode: parsed.googleErrorCode,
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
        errorCategory: parsed.category,
        httpStatus: parsed.httpStatus,
        googleErrorCode: parsed.googleErrorCode,
        message: classified.message,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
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

  const { audioAi } = ensureClients();
  const base64Audio = audioBuffer.toString('base64');
  const startedAt = Date.now();
  const model = 'gemini-3.5-transcribe';

  const interaction = await runGeminiCall(
    {
      operation: 'transcribe_audio',
      model,
      timeoutMs: TRANSCRIPTION_TIMEOUT_MS,
      maxRetries: 0,
      context: 'transcription',
    },
    ({ remainingBudgetMs, signal }) =>
      audioAi.interactions.create(
        {
          model,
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
        },
        {
          timeout_ms: remainingBudgetMs,
          maxRetries: 0,
          signal,
        },
      ),
  );

  const transcript = (interaction.output_text ?? '').trim();
  logStageTiming('audio_transcription', Date.now() - startedAt, {
    model,
    bytes: audioBuffer.byteLength,
    hasTranscript: Boolean(transcript),
  });
  return transcript;
}

export async function synthesizeSpeechWithGemini(
  text: string,
  voice: TtsVoiceName = 'Kore',
): Promise<Buffer> {
  const { audioAi } = ensureClients();
  const startedAt = Date.now();
  const model = 'gemini-3.8-flash-lite-tts';

  const interaction = await runGeminiCall(
    {
      operation: 'synthesize_speech',
      model,
      timeoutMs: TTS_TIMEOUT_MS,
      maxRetries: 0,
      context: 'tts',
    },
    ({ remainingBudgetMs, signal }) =>
      audioAi.interactions.create(
        {
          model,
          input: [
            {
              type: 'text',
              text,
              annotations: [
                {
                  type: 'speech_metadata',
                  style:
                    'Calm, composed, intelligent, warm, and crisp executive personal assistant with natural conversational pacing and brief pauses',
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
        },
        {
          timeout_ms: remainingBudgetMs,
          maxRetries: 0,
          signal,
        },
      ),
  );

  const base64Audio = interaction.output_audio?.data;
  if (!base64Audio) {
    throw new GeminiQuotaOrAuthError('Gemini TTS returned no audio output.', 'UPSTREAM');
  }
  logStageTiming('tts_generation', Date.now() - startedAt, {
    model,
    voice,
    chars: text.length,
  });
  return Buffer.from(base64Audio, 'base64');
}

export async function runGroundedWebResearch(
  query: string,
  model: string = resolveGeminiChatModel(process.env.GEMINI_CHAT_MODEL),
): Promise<{
  summary: string;
  sources: Array<{ title?: string; url: string }>;
}> {
  const { ai } = ensureClients();
  const startedAt = Date.now();

  const interaction = await runGeminiCall(
    {
      operation: 'web_research',
      model,
      timeoutMs: WEB_RESEARCH_TIMEOUT_MS,
      maxRetries: 0,
    },
    ({ remainingBudgetMs, signal }) =>
      ai.interactions.create(
        {
          model,
          input: `Research this query and provide a concise, factual summary in plain text (no Markdown formatting). Include dates where relevant:\n\n${query}`,
          tools: [{ type: 'google_search' }],
          generation_config: resolveGenerationConfigForModel(model),
          store: false,
        },
        {
          timeout_ms: remainingBudgetMs,
          maxRetries: 0,
          signal,
        },
      ),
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
    model,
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
  model?: string;
  systemInstruction: string;
  historyTranscript: Array<{ role: 'user' | 'assistant'; content: string }>;
  userPrompt: string;
  attachment?: MultimodalAttachment;
  integrations: readonly JarvisIntegration[];
  integrationContext: IntegrationContext;
}

export async function generateJarvisReply(
  options: GenerateJarvisReplyOptions,
): Promise<{ text: string; toolsUsed: string[]; model: string }> {
  const { ai } = ensureClients();
  const model = options.model || resolveGeminiChatModel(process.env.GEMINI_CHAT_MODEL);
  const startedAt = Date.now();
  const timeoutMs = options.attachment
    ? GEMINI_MULTIMODAL_TIMEOUT_MS
    : GEMINI_GENERATION_TIMEOUT_MS;
  const generationConfig = resolveGenerationConfigForModel(model);

  const historyBlock =
    options.historyTranscript.length > 0
      ? [
          '',
          'Recent conversation history (oldest to newest):',
          ...options.historyTranscript.map(
            (turn) => `${turn.role === 'assistant' ? 'JARVIS' : 'Sir'}: ${turn.content}`,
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

  const initialStartedAt = Date.now();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let currentInteraction: any = await runGeminiCall(
    {
      operation: 'generate_reply_initial',
      model,
      timeoutMs,
      maxRetries: MAX_TRANSIENT_RETRIES,
    },
    ({ remainingBudgetMs, signal }) =>
      ai.interactions.create(
        {
          model,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          input: inputBlocks as any,
          system_instruction: fullSystemInstruction,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ...(tools.length > 0 ? { tools: tools as any } : {}),
          generation_config: generationConfig,
          store: false,
        },
        {
          timeout_ms: remainingBudgetMs,
          maxRetries: 0,
          signal,
        },
      ),
  );

  const initialSteps: Array<Record<string, unknown>> = currentInteraction.steps ?? [];
  const initialHasToolCalls = initialSteps.some((step) => step.type === 'function_call');
  logStageTiming('gemini_initial_generation', Date.now() - initialStartedAt, {
    model,
    hasToolCalls: initialHasToolCalls,
    toolCountAvailable: tools.length,
  });

  const toolsUsed: string[] = [];
  const accumulatedTurnHistory: Array<Record<string, unknown>> = [
    { type: 'user_input', content: inputBlocks },
    ...initialSteps,
  ];

  // Bounded function-calling loop (max 2 tool rounds)
  if (tools.length > 0 && initialHasToolCalls) {
    let finalGenerationStartedAt = 0;
    let roundsExecuted = 0;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const steps: Array<Record<string, unknown>> = currentInteraction.steps ?? [];
      const functionCalls = steps.filter((step) => step.type === 'function_call');
      if (functionCalls.length === 0) {
        break;
      }

      roundsExecuted = round + 1;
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
        round: roundsExecuted,
        toolCount: functionCalls.length,
        tools: functionCalls.map((c) => String(c.name ?? '')),
      });

      accumulatedTurnHistory.push(...resultSteps);

      finalGenerationStartedAt = Date.now();
      currentInteraction = await runGeminiCall(
        {
          operation: `generate_reply_tool_round_${roundsExecuted}`,
          model,
          timeoutMs,
          maxRetries: 0,
        },
        ({ remainingBudgetMs, signal }) =>
          ai.interactions.create(
            {
              model,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              input: accumulatedTurnHistory as any,
              system_instruction: fullSystemInstruction,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              tools: tools as any,
              generation_config: generationConfig,
              store: false,
            },
            {
              timeout_ms: remainingBudgetMs,
              maxRetries: 0,
              signal,
            },
          ),
      );

      accumulatedTurnHistory.push(...(currentInteraction.steps ?? []));
    }

    if (finalGenerationStartedAt > 0) {
      logStageTiming('gemini_final_generation', Date.now() - finalGenerationStartedAt, {
        model,
        roundsExecuted,
      });
    }
  }

  logStageTiming('gemini_generation', Date.now() - startedAt, {
    model,
    toolsUsedCount: toolsUsed.length,
    toolCountAvailable: tools.length,
  });

  const finalText = (currentInteraction.output_text ?? '').trim();
  return {
    text:
      finalText ||
      'I finished checking on that, though I do not have anything further to add.',
    toolsUsed,
    model,
  };
}
