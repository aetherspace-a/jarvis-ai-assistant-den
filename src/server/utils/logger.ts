export type LogLevel = 'info' | 'warn' | 'error';

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) {
    return undefined;
  }
  const redactedKeys =
    /token|secret|key|password|authorization|prompt|transcript|caption|content|reply|messageText|memoryContent/i;
  const output: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (redactedKeys.test(k)) {
      output[k] = '[REDACTED]';
    } else if (v instanceof Error) {
      output[k] = { message: v.message, name: v.name };
    } else {
      output[k] = v;
    }
  }
  return output;
}

export function log(
  level: LogLevel,
  event: string,
  meta?: Record<string, unknown>,
): void {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...(meta ? { meta: sanitizeMeta(meta) } : {}),
  };
  const serialized = JSON.stringify(entry);
  if (level === 'error') {
    console.error(serialized);
  } else if (level === 'warn') {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
}

export type PipelineStage =
  | 'telegram_update_received'
  | 'supabase_user_lookup'
  | 'memory_retrieval'
  | 'history_retrieval'
  | 'reminders_retrieval'
  | 'audio_download'
  | 'audio_transcription'
  | 'file_download'
  | 'gemini_initial_generation'
  | 'gemini_final_generation'
  | 'gemini_generation'
  | 'tool_execution'
  | 'tts_generation'
  | 'telegram_delivery'
  | 'total_processing_time';

export function logStageTiming(
  stage: PipelineStage,
  durationMs: number,
  meta?: Record<string, unknown>,
): void {
  log('info', 'jarvis_stage_timing', {
    stage,
    durationMs: Math.max(0, Math.round(durationMs)),
    ...meta,
  });
}
