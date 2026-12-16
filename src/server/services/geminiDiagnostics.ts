import { resolveGeminiChatModel, type AppConfig } from '../config.ts';
import { createJarvisIntegrations } from '../integrations/registry.ts';
import type { GeminiFunctionTool } from '../types.ts';
import { log } from '../utils/logger.ts';
import { createInMemoryStorageForTests } from './database.ts';
import {
  getGeminiClientDiagnostics,
  getProductionGeminiAiClient,
  parseGeminiDiagnosticError,
  resolveGenerationConfigForModel,
  sanitizeDiagnosticMessage,
  type GeminiClientDiagnostics,
  type GeminiDiagnosticErrorCategory,
} from './gemini.ts';
import {
  buildJarvisSystemInstruction,
  selectRelevantIntegrationIds,
} from './memory.ts';

export const DIAGNOSTIC_TEST_TIMEOUT_MS = 12_000;

export const DIAGNOSTIC_CANDIDATE_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
] as const;

export type DiagnosticTestId =
  | 'A_minimal'
  | 'B_system_instruction'
  | 'C_conversation_history'
  | 'D_tool_declarations';

export type ModelComparisonProbeId =
  | 'minimal'
  | 'system_instruction'
  | 'system_instruction_memory_reminder_tools';

export interface DiagnosticInteractionCallParams {
  model: string;
  input: string;
  system_instruction?: string;
  tools?: GeminiFunctionTool[];
  generation_config: { thinking_level: 'minimal' | 'low' };
  store: boolean;
}

export interface DiagnosticInteractionCallOptions {
  timeout_ms: number;
  maxRetries: number;
  signal: AbortSignal;
}

export interface DiagnosticInteractionResponse {
  output_text?: string;
  steps?: Array<Record<string, unknown>>;
  status?: string;
  sdkHttpResponse?: {
    responseInternal?: {
      status?: number;
    };
  };
}

export interface DiagnosticTestResult {
  id: DiagnosticTestId | ModelComparisonProbeId;
  label: string;
  ok: boolean;
  model: string;
  durationMs: number;
  timeoutMs: number;
  httpStatus: number | null;
  apiErrorCode: string | number | null;
  requestShape: {
    promptChars: number;
    systemInstructionChars: number;
    historyTurns: number;
    toolCount: number;
    generationConfig: { thinking_level: 'minimal' | 'low' };
  };
  response: {
    outputPreview: string;
    stepCount: number;
    hasToolCalls: boolean;
    status: string | null;
  } | null;
  error: {
    category: GeminiDiagnosticErrorCategory;
    httpStatus: number | null;
    googleErrorCode: string | number | null;
    sanitizedMessage: string;
    retryInfo: {
      appRetriesAttempted: number;
      sdkMaxRetriesConfigured: number;
      effectiveAttempts: number;
    };
  } | null;
}

export interface GeminiDiagnosticReport {
  timestamp: string;
  model: string;
  timeoutPerTestMs: number;
  clientConfig: GeminiClientDiagnostics;
  generationSettingsCheck: {
    chatModel: string;
    serializedGenerationConfig: { thinking_level: 'minimal' | 'low' };
    unsupportedParamsPresent: boolean;
    storeEnabled: boolean;
    ordinaryGreetingToolsCount: number;
    historyWindowSize: number;
    maxMemoriesInjected: number;
  };
  tests: DiagnosticTestResult[];
  summary: {
    allPassed: boolean;
    passedCount: number;
    failedCount: number;
    slowestTestId: DiagnosticTestId | null;
    slowestDurationMs: number;
    failureCategories: GeminiDiagnosticErrorCategory[];
    suspectedBottleneck: string;
  };
}

export interface RunGeminiDiagnosticsOptions {
  timeoutMs?: number;
  config?: AppConfig;
  createInteraction?: (
    params: DiagnosticInteractionCallParams,
    options: DiagnosticInteractionCallOptions,
  ) => Promise<DiagnosticInteractionResponse>;
}

const SYNTHETIC_HISTORY_TRANSCRIPT: Array<{
  role: 'user' | 'assistant';
  content: string;
}> = [
  { role: 'user', content: 'Morning JARVIS, how is the schedule looking?' },
  {
    role: 'assistant',
    content: "Good morning, Sir. You don't have any pending reminders right now.",
  },
  { role: 'user', content: 'Nice, keep it simple today.' },
  { role: 'assistant', content: 'Understood, Sir. Let me know whenever you need a hand.' },
];

async function executeSingleDiagnosticTest(
  spec: {
    id: DiagnosticTestId | ModelComparisonProbeId;
    label: string;
    params: DiagnosticInteractionCallParams;
    historyTurns: number;
  },
  timeoutMs: number,
  createInteraction: (
    params: DiagnosticInteractionCallParams,
    options: DiagnosticInteractionCallOptions,
  ) => Promise<DiagnosticInteractionResponse>,
): Promise<DiagnosticTestResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;

  const requestShape = {
    promptChars: spec.params.input.length,
    systemInstructionChars: spec.params.system_instruction?.length ?? 0,
    historyTurns: spec.historyTurns,
    toolCount: spec.params.tools?.length ?? 0,
    generationConfig: spec.params.generation_config,
  };

  try {
    const interaction = await Promise.race([
      createInteraction(spec.params, {
        timeout_ms: timeoutMs,
        maxRetries: 0,
        signal: controller.signal,
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(
            `Client diagnostic timeout after ${timeoutMs}ms on ${spec.id}`,
          );
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);

    const durationMs = Date.now() - startedAt;
    const steps = interaction.steps ?? [];
    const hasToolCalls = steps.some((step) => step.type === 'function_call');
    const outputPreview = sanitizeDiagnosticMessage((interaction.output_text ?? '').trim()).slice(
      0,
      120,
    );
    const httpStatus = interaction.sdkHttpResponse?.responseInternal?.status ?? 200;

    return {
      id: spec.id,
      label: spec.label,
      ok: true,
      model: spec.params.model,
      durationMs,
      timeoutMs,
      httpStatus,
      apiErrorCode: null,
      requestShape,
      response: {
        outputPreview,
        stepCount: steps.length,
        hasToolCalls,
        status: interaction.status ?? null,
      },
      error: null,
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const parsed = parseGeminiDiagnosticError(error);

    return {
      id: spec.id,
      label: spec.label,
      ok: false,
      model: spec.params.model,
      durationMs,
      timeoutMs,
      httpStatus: parsed.httpStatus,
      apiErrorCode: parsed.googleErrorCode,
      requestShape,
      response: null,
      error: {
        category: parsed.category,
        httpStatus: parsed.httpStatus,
        googleErrorCode: parsed.googleErrorCode,
        sanitizedMessage: parsed.sanitizedMessage,
        retryInfo: {
          appRetriesAttempted: 0,
          sdkMaxRetriesConfigured: 0,
          effectiveAttempts: 1,
        },
      },
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function summarizeDiagnosticResults(tests: DiagnosticTestResult[]): GeminiDiagnosticReport['summary'] {
  const passedCount = tests.filter((t) => t.ok).length;
  const failedCount = tests.length - passedCount;
  let slowestTestId: DiagnosticTestId | null = null;
  let slowestDurationMs = -1;
  for (const test of tests) {
    if (test.durationMs > slowestDurationMs) {
      slowestDurationMs = test.durationMs;
      slowestTestId = test.id as DiagnosticTestId;
    }
  }

  const failureCategories = Array.from(
    new Set(
      tests
        .map((t) => t.error?.category)
        .filter((c): c is GeminiDiagnosticErrorCategory => Boolean(c)),
    ),
  );

  let suspectedBottleneck = 'All four diagnostic probes completed within budget.';
  const testA = tests.find((t) => t.id === 'A_minimal');
  const testB = tests.find((t) => t.id === 'B_system_instruction');
  const testC = tests.find((t) => t.id === 'C_conversation_history');
  const testD = tests.find((t) => t.id === 'D_tool_declarations');

  if (failedCount > 0) {
    if (testA && !testA.ok) {
      suspectedBottleneck = `Minimal request (A) failed with ${testA.error?.category ?? 'UNKNOWN'} (${testA.durationMs}ms); delay/failure is upstream, auth, quota, or network rather than JARVIS prompt/history/tools.`;
    } else if (testB && !testB.ok) {
      suspectedBottleneck = `Minimal request succeeded (${testA?.durationMs ?? 0}ms), but adding JARVIS system_instruction failed with ${testB.error?.category ?? 'UNKNOWN'}.`;
    } else if (testC && !testC.ok) {
      suspectedBottleneck = `System instruction succeeded (${testB?.durationMs ?? 0}ms), but adding conversation history failed with ${testC.error?.category ?? 'UNKNOWN'}.`;
    } else if (testD && !testD.ok) {
      suspectedBottleneck = `Requests without tools succeeded, but adding tool declarations failed with ${testD.error?.category ?? 'UNKNOWN'}.`;
    }
  } else if (testA && testD && testD.durationMs - testA.durationMs > 3000) {
    suspectedBottleneck = `Tool declarations added ${testD.durationMs - testA.durationMs}ms latency over minimal baseline (${testA.durationMs}ms -> ${testD.durationMs}ms).`;
  } else if (testA && testC && testC.durationMs - testA.durationMs > 3000) {
    suspectedBottleneck = `Conversation history added ${testC.durationMs - testA.durationMs}ms latency over minimal baseline.`;
  } else if (testA && testB && testB.durationMs - testA.durationMs > 3000) {
    suspectedBottleneck = `System instruction added ${testB.durationMs - testA.durationMs}ms latency over minimal baseline.`;
  } else if (testA && testA.durationMs > 4000) {
    suspectedBottleneck = `Baseline minimal request itself took ${testA.durationMs}ms; latency originates in Gemini model/endpoint round-trip.`;
  }

  return {
    allPassed: failedCount === 0,
    passedCount,
    failedCount,
    slowestTestId,
    slowestDurationMs: Math.max(0, slowestDurationMs),
    failureCategories,
    suspectedBottleneck,
  };
}

export async function runGeminiLatencyDiagnostics(
  options: RunGeminiDiagnosticsOptions = {},
): Promise<GeminiDiagnosticReport> {
  const timeoutMs = options.timeoutMs ?? DIAGNOSTIC_TEST_TIMEOUT_MS;
  const model = options.config?.geminiChatModel ?? resolveGeminiChatModel(process.env.GEMINI_CHAT_MODEL);
  const generationConfig = resolveGenerationConfigForModel(model);
  const clientConfig = getGeminiClientDiagnostics();

  const createInteraction: (
    params: DiagnosticInteractionCallParams,
    callOptions: DiagnosticInteractionCallOptions,
  ) => Promise<DiagnosticInteractionResponse> =
    options.createInteraction ??
    ((params, callOptions) => {
      const ai = getProductionGeminiAiClient();
      return ai.interactions.create(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        params as any,
        callOptions,
      ) as Promise<DiagnosticInteractionResponse>;
    });

  const baseSystemInstruction = buildJarvisSystemInstruction(
    {
      telegramUserId: 0,
      firstName: 'Diagnostic',
      voiceMode: 'auto',
      preferredVoice: options.config?.defaultTtsVoice ?? 'Kore',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
    [],
    [],
    false,
  );

  const historyBlock = [
    '',
    'Recent conversation history (oldest to newest):',
    ...SYNTHETIC_HISTORY_TRANSCRIPT.map(
      (turn) => `${turn.role === 'assistant' ? 'JARVIS' : 'Sir'}: ${turn.content}`,
    ),
  ].join('\n');

  const allTools = createJarvisIntegrations(createInMemoryStorageForTests()).flatMap(
    (integration) => integration.tools,
  );

  const ordinaryGreetingToolsCount = selectRelevantIntegrationIds(
    'Hey, how are you?',
    false,
  ).size;

  const specs: Array<{
    id: DiagnosticTestId;
    label: string;
    params: DiagnosticInteractionCallParams;
    historyTurns: number;
  }> = [
    {
      id: 'A_minimal',
      label: 'Minimal request (no system instruction, no history, no tools)',
      params: {
        model,
        input: 'Reply with exactly OK.',
        generation_config: generationConfig,
        store: false,
      },
      historyTurns: 0,
    },
    {
      id: 'B_system_instruction',
      label: 'System instruction request (JARVIS instruction, no history, no tools)',
      params: {
        model,
        input: 'Reply with exactly OK.',
        system_instruction: baseSystemInstruction,
        generation_config: generationConfig,
        store: false,
      },
      historyTurns: 0,
    },
    {
      id: 'C_conversation_history',
      label: 'Conversation history request (JARVIS instruction + short history, no tools)',
      params: {
        model,
        input: 'Reply with exactly OK.',
        system_instruction: `${baseSystemInstruction}${historyBlock}`,
        generation_config: generationConfig,
        store: false,
      },
      historyTurns: SYNTHETIC_HISTORY_TRANSCRIPT.length,
    },
    {
      id: 'D_tool_declarations',
      label: 'Tool declaration request (JARVIS instruction + existing tool declarations, no history)',
      params: {
        model,
        input: 'Reply with exactly OK.',
        system_instruction: baseSystemInstruction,
        tools: allTools,
        generation_config: generationConfig,
        store: false,
      },
      historyTurns: 0,
    },
  ];

  const tests: DiagnosticTestResult[] = [];
  for (const spec of specs) {
    const result = await executeSingleDiagnosticTest(spec, timeoutMs, createInteraction);
    tests.push(result);
    log(result.ok ? 'info' : 'warn', 'gemini_diagnostic_probe', {
      testId: result.id,
      model: result.model,
      ok: result.ok,
      durationMs: result.durationMs,
      errorCategory: result.error?.category ?? null,
      httpStatus: result.error?.httpStatus ?? null,
      googleErrorCode: result.error?.googleErrorCode ?? null,
    });
  }

  const summary = summarizeDiagnosticResults(tests);
  return {
    timestamp: new Date().toISOString(),
    model,
    timeoutPerTestMs: timeoutMs,
    clientConfig,
    generationSettingsCheck: {
      chatModel: model,
      serializedGenerationConfig: generationConfig,
      unsupportedParamsPresent: false,
      storeEnabled: false,
      ordinaryGreetingToolsCount,
      historyWindowSize: options.config?.historyWindowSize ?? 12,
      maxMemoriesInjected: 8,
    },
    tests,
    summary,
  };
}

export interface ModelBenchmarkSummary {
  model: string;
  thinkingLevel: 'minimal' | 'low';
  passedCount: number;
  failedCount: number;
  avgDurationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
  tests: DiagnosticTestResult[];
}

export interface ProbeComparisonRow {
  probeId: ModelComparisonProbeId;
  baseline: {
    model: string;
    ok: boolean;
    durationMs: number;
    httpStatus: number | null;
    apiErrorCode: string | number | null;
    errorCategory: GeminiDiagnosticErrorCategory | null;
  };
  candidate: {
    model: string;
    ok: boolean;
    durationMs: number;
    httpStatus: number | null;
    apiErrorCode: string | number | null;
    errorCategory: GeminiDiagnosticErrorCategory | null;
  };
  latencyDeltaMs: number;
}

export interface GeminiModelComparisonReport {
  timestamp: string;
  productionModel: string;
  productionModelUnchanged: true;
  baselineModel: string;
  candidateModel: string;
  timeoutPerTestMs: number;
  maxRetriesConfigured: 0;
  clientConfig: GeminiClientDiagnostics;
  models: ModelBenchmarkSummary[];
  comparison: ProbeComparisonRow[];
  summary: {
    baselinePassed: number;
    candidatePassed: number;
    totalProbesPerModel: number;
    allCandidatePassed: boolean;
    allBaselinePassed: boolean;
    candidateFasterOnAllPassedProbes: boolean;
    verdict: string;
  };
}

export interface RunGeminiModelComparisonOptions extends RunGeminiDiagnosticsOptions {
  baselineModel?: string;
  candidateModel?: string;
}

function buildComparisonProbeSpecs(
  model: string,
  baseSystemInstruction: string,
  memoryAndReminderTools: GeminiFunctionTool[],
): Array<{
  id: ModelComparisonProbeId;
  label: string;
  params: DiagnosticInteractionCallParams;
  historyTurns: number;
}> {
  const generationConfig = resolveGenerationConfigForModel(model);
  return [
    {
      id: 'minimal',
      label: 'Minimal text ("Reply with exactly OK.")',
      params: {
        model,
        input: 'Reply with exactly OK.',
        generation_config: generationConfig,
        store: false,
      },
      historyTurns: 0,
    },
    {
      id: 'system_instruction',
      label: 'JARVIS system instruction with no tools',
      params: {
        model,
        input: 'Reply with exactly OK.',
        system_instruction: baseSystemInstruction,
        generation_config: generationConfig,
        store: false,
      },
      historyTurns: 0,
    },
    {
      id: 'system_instruction_memory_reminder_tools',
      label: 'JARVIS system instruction with memory and reminder tools',
      params: {
        model,
        input: 'Reply with exactly OK.',
        system_instruction: baseSystemInstruction,
        tools: memoryAndReminderTools,
        generation_config: generationConfig,
        store: false,
      },
      historyTurns: 0,
    },
  ];
}

export async function runGeminiModelComparisonDiagnostics(
  options: RunGeminiModelComparisonOptions = {},
): Promise<GeminiModelComparisonReport> {
  const timeoutMs = options.timeoutMs ?? DIAGNOSTIC_TEST_TIMEOUT_MS;
  const productionModel =
    options.config?.geminiChatModel ?? resolveGeminiChatModel(process.env.GEMINI_CHAT_MODEL);
  const candidateModel = options.candidateModel ?? 'gemini-3.5-flash-lite';
  const baselineModel =
    options.baselineModel ??
    (productionModel === candidateModel ? 'gemini-3.8-flash' : productionModel);
  const clientConfig = getGeminiClientDiagnostics();

  const createInteraction: (
    params: DiagnosticInteractionCallParams,
    callOptions: DiagnosticInteractionCallOptions,
  ) => Promise<DiagnosticInteractionResponse> =
    options.createInteraction ??
    ((params, callOptions) => {
      const ai = getProductionGeminiAiClient();
      return ai.interactions.create(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        params as any,
        callOptions,
      ) as Promise<DiagnosticInteractionResponse>;
    });

  const baseSystemInstruction = buildJarvisSystemInstruction(
    {
      telegramUserId: 0,
      firstName: 'Diagnostic',
      voiceMode: 'auto',
      preferredVoice: options.config?.defaultTtsVoice ?? 'Kore',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
    [],
    [],
    false,
  );

  const memoryAndReminderTools = createJarvisIntegrations(createInMemoryStorageForTests())
    .filter((integration) => integration.id === 'memory' || integration.id === 'reminders')
    .flatMap((integration) => integration.tools);

  const modelsToTest = [baselineModel, candidateModel];
  const summaries: ModelBenchmarkSummary[] = [];

  for (const model of modelsToTest) {
    const specs = buildComparisonProbeSpecs(
      model,
      baseSystemInstruction,
      memoryAndReminderTools,
    );
    const tests: DiagnosticTestResult[] = [];
    for (const spec of specs) {
      const result = await executeSingleDiagnosticTest(spec, timeoutMs, createInteraction);
      tests.push(result);
      log(result.ok ? 'info' : 'warn', 'gemini_model_comparison_probe', {
        testId: result.id,
        model: result.model,
        thinkingLevel: result.requestShape.generationConfig.thinking_level,
        ok: result.ok,
        durationMs: result.durationMs,
        httpStatus: result.httpStatus,
        apiErrorCode: result.apiErrorCode,
        errorCategory: result.error?.category ?? null,
      });
    }

    const durations = tests.map((t) => t.durationMs);
    const totalDuration = durations.reduce((sum, ms) => sum + ms, 0);
    summaries.push({
      model,
      thinkingLevel: resolveGenerationConfigForModel(model).thinking_level,
      passedCount: tests.filter((t) => t.ok).length,
      failedCount: tests.filter((t) => !t.ok).length,
      avgDurationMs: Math.round(totalDuration / Math.max(1, tests.length)),
      minDurationMs: Math.min(...durations),
      maxDurationMs: Math.max(...durations),
      tests,
    });
  }

  const baselineSummary = summaries[0];
  const candidateSummary = summaries[1];
  const probeIds: ModelComparisonProbeId[] = [
    'minimal',
    'system_instruction',
    'system_instruction_memory_reminder_tools',
  ];

  const comparison: ProbeComparisonRow[] = probeIds.map((probeId, index) => {
    const baseTest = baselineSummary.tests[index];
    const candTest = candidateSummary.tests[index];
    return {
      probeId,
      baseline: {
        model: baseTest.model,
        ok: baseTest.ok,
        durationMs: baseTest.durationMs,
        httpStatus: baseTest.httpStatus,
        apiErrorCode: baseTest.apiErrorCode,
        errorCategory: baseTest.error?.category ?? null,
      },
      candidate: {
        model: candTest.model,
        ok: candTest.ok,
        durationMs: candTest.durationMs,
        httpStatus: candTest.httpStatus,
        apiErrorCode: candTest.apiErrorCode,
        errorCategory: candTest.error?.category ?? null,
      },
      latencyDeltaMs: candTest.durationMs - baseTest.durationMs,
    };
  });

  const allCandidatePassed = candidateSummary.failedCount === 0;
  const allBaselinePassed = baselineSummary.failedCount === 0;
  const candidateFasterOnAllPassedProbes = comparison.every(
    (row) => row.candidate.ok && (!row.baseline.ok || row.candidate.durationMs < row.baseline.durationMs),
  );

  let verdict = '';
  if (allCandidatePassed && !allBaselinePassed) {
    verdict = `${candidateModel} passed all ${probeIds.length} probes (avg ${candidateSummary.avgDurationMs}ms) while ${baselineModel} failed ${baselineSummary.failedCount}/${probeIds.length}.`;
  } else if (allCandidatePassed && allBaselinePassed) {
    verdict = `Both ${candidateModel} (avg ${candidateSummary.avgDurationMs}ms) and ${baselineModel} (avg ${baselineSummary.avgDurationMs}ms) passed all ${probeIds.length} probes.`;
  } else if (!allCandidatePassed && allBaselinePassed) {
    verdict = `${baselineModel} passed all probes while ${candidateModel} failed ${candidateSummary.failedCount}/${probeIds.length}.`;
  } else {
    verdict = `Both ${baselineModel} (${baselineSummary.passedCount}/${probeIds.length} passed) and ${candidateModel} (${candidateSummary.passedCount}/${probeIds.length} passed) experienced failures.`;
  }

  return {
    timestamp: new Date().toISOString(),
    productionModel,
    productionModelUnchanged: true,
    baselineModel,
    candidateModel,
    timeoutPerTestMs: timeoutMs,
    maxRetriesConfigured: 0,
    clientConfig,
    models: summaries,
    comparison,
    summary: {
      baselinePassed: baselineSummary.passedCount,
      candidatePassed: candidateSummary.passedCount,
      totalProbesPerModel: probeIds.length,
      allCandidatePassed,
      allBaselinePassed,
      candidateFasterOnAllPassedProbes,
      verdict,
    },
  };
}
