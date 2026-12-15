import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let cachedFfmpegAvailable: boolean | null = null;

export async function isFfmpegAvailable(): Promise<boolean> {
  if (cachedFfmpegAvailable !== null) {
    return cachedFfmpegAvailable;
  }
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 3_000 });
    cachedFfmpegAvailable = true;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

export function normalizeAudioMimeType(
  mimeType: string | undefined,
  fileName?: string,
): string {
  const clean = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (clean === 'audio/oga' || clean === 'application/ogg') {
    return 'audio/ogg';
  }
  if (clean.startsWith('audio/')) {
    return clean;
  }
  const ext = path.extname(fileName ?? '').toLowerCase();
  switch (ext) {
    case '.oga':
    case '.ogg':
    case '.opus':
      return 'audio/ogg';
    case '.mp3':
      return 'audio/mp3';
    case '.wav':
      return 'audio/wav';
    case '.m4a':
      return 'audio/mp4';
    case '.webm':
      return 'audio/webm';
    case '.flac':
      return 'audio/flac';
    default:
      return 'audio/ogg';
  }
}

export interface WavMetadata {
  valid: boolean;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: number;
  durationSeconds: number;
}

export function parseWavMetadata(buffer: Buffer): WavMetadata {
  if (
    buffer.length < 44 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return {
      valid: false,
      sampleRate: 24_000,
      channels: 1,
      bitsPerSample: 16,
      dataBytes: Math.max(0, buffer.length - 44),
      durationSeconds: 1,
    };
  }

  const channels = buffer.readUInt16LE(22) || 1;
  const sampleRate = buffer.readUInt32LE(24) || 24_000;
  const byteRate = buffer.readUInt32LE(28) || sampleRate * channels * 2;
  const bitsPerSample = buffer.readUInt16LE(34) || 16;

  let dataBytes = buffer.length - 44;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (chunkId === 'data') {
      dataBytes = Math.min(chunkSize, buffer.length - (offset + 8));
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  const durationSeconds = Math.max(1, Math.round(dataBytes / Math.max(1, byteRate)));
  return {
    valid: true,
    sampleRate,
    channels,
    bitsPerSample,
    dataBytes,
    durationSeconds,
  };
}

export function prepareTextForSpeech(text: string, maxChars: number = 1_400): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' Code snippet omitted in audio. ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'the linked webpage')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\n{2,}/g, '. ')
    .replace(/\n/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) {
    return cleaned;
  }

  const truncated = cleaned.slice(0, maxChars);
  const lastPeriod = Math.max(
    truncated.lastIndexOf('. '),
    truncated.lastIndexOf('! '),
    truncated.lastIndexOf('? '),
  );
  if (lastPeriod > maxChars * 0.5) {
    return truncated.slice(0, lastPeriod + 1).trim();
  }
  return `${truncated.trim()}...`;
}

export interface TelegramVoicePayload {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  method: 'sendVoice' | 'sendAudio';
  durationSeconds: number;
}

export async function convertWavToTelegramVoice(
  wavBuffer: Buffer,
): Promise<TelegramVoicePayload> {
  const meta = parseWavMetadata(wavBuffer);
  const hasFfmpeg = await isFfmpegAvailable();

  if (!hasFfmpeg) {
    return {
      buffer: wavBuffer,
      filename: 'jarvis-reply.wav',
      mimeType: 'audio/wav',
      method: 'sendAudio',
      durationSeconds: meta.durationSeconds,
    };
  }

  const id = crypto.randomUUID();
  const inputPath = path.join(os.tmpdir(), `jarvis-in-${id}.wav`);
  const outputPath = path.join(os.tmpdir(), `jarvis-out-${id}.ogg`);

  try {
    await fs.writeFile(inputPath, wavBuffer);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inputPath,
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-vbr',
        'on',
        '-application',
        'voip',
        '-ac',
        '1',
        outputPath,
      ],
      { timeout: 15_000 },
    );
    const oggBuffer = await fs.readFile(outputPath);
    return {
      buffer: oggBuffer,
      filename: 'jarvis-reply.ogg',
      mimeType: 'audio/ogg',
      method: 'sendVoice',
      durationSeconds: meta.durationSeconds,
    };
  } catch {
    return {
      buffer: wavBuffer,
      filename: 'jarvis-reply.wav',
      mimeType: 'audio/wav',
      method: 'sendAudio',
      durationSeconds: meta.durationSeconds,
    };
  } finally {
    await Promise.allSettled([
      fs.rm(inputPath, { force: true }),
      fs.rm(outputPath, { force: true }),
    ]);
  }
}
