import type {
  GenerateRequestPayload,
  GenerateResponsePayload,
  WordTiming,
} from '../types';
import { validateGeneratePayload } from './speechLogic';
import { parseScreenplayScript, type ParsedScreenplayResult } from './screenplayParser';
import { alignWordsToEnvelope, generateWordLevelSrt } from './subtitleGenerator';

export function normalizeWordTimings(timings?: WordTiming[]): WordTiming[] {
  if (!Array.isArray(timings) || timings.length === 0) {
    return [];
  }

  let prevEndMs = 0;
  return timings
    .filter((item) => item && typeof item.word === 'string' && item.word.trim().length > 0)
    .map((item) => {
      const rawStartMs = Number.isFinite(item.startMs)
        ? item.startMs
        : Number.isFinite(item.startSeconds)
          ? Math.round(item.startSeconds * 1000)
          : prevEndMs;
      const startMs = Math.max(0, Math.round(rawStartMs));

      const rawEndMs = Number.isFinite(item.endMs)
        ? item.endMs
        : Number.isFinite(item.endSeconds)
          ? Math.round(item.endSeconds * 1000)
          : startMs + 120;
      const endMs = Math.max(startMs + 20, Math.round(rawEndMs));
      prevEndMs = endMs;

      const startSeconds = Number.isFinite(item.startSeconds)
        ? Number(item.startSeconds.toFixed(3))
        : Number((startMs / 1000).toFixed(3));
      const endSeconds = Number.isFinite(item.endSeconds)
        ? Number(Math.max(startSeconds + 0.02, item.endSeconds).toFixed(3))
        : Number((endMs / 1000).toFixed(3));

      return {
        word: item.word.trim(),
        startMs,
        endMs,
        startSeconds,
        endSeconds,
        ...(typeof item.segmentIndex === 'number' ? { segmentIndex: item.segmentIndex } : {}),
        ...(item.emotion ? { emotion: item.emotion } : {}),
      };
    });
}

export function buildFallbackWaveformPeaks(
  wordTimings?: WordTiming[],
  durationSeconds = 0,
  bucketCount = 96
): number[] {
  const safeCount = Math.max(16, bucketCount);
  const timings = normalizeWordTimings(wordTimings);
  const effectiveDuration =
    durationSeconds > 0
      ? durationSeconds
      : timings.length > 0
        ? timings[timings.length - 1].endSeconds
        : 1;

  if (timings.length === 0) {
    return Array.from({ length: safeCount }, (_, i) =>
      Number((0.22 + 0.45 * Math.abs(Math.sin(i * 0.45 + 0.7))).toFixed(3))
    );
  }

  return Array.from({ length: safeCount }, (_, idx) => {
    const tCenter = ((idx + 0.5) / safeCount) * effectiveDuration;
    const activeWord = timings.find(
      (w) => tCenter >= w.startSeconds && tCenter <= w.endSeconds
    );
    if (!activeWord) {
      return 0.08;
    }
    const wordSpan = Math.max(0.04, activeWord.endSeconds - activeWord.startSeconds);
    const localProgress = (tCenter - activeWord.startSeconds) / wordSpan;
    const envelope = Math.sin(Math.PI * Math.min(1, Math.max(0, localProgress)));
    const syllableMod = 0.72 + 0.28 * Math.abs(Math.sin(idx * 1.35 + activeWord.word.length));
    return Number(Math.max(0.14, Math.min(1, 0.25 + 0.75 * envelope * syllableMod)).toFixed(3));
  });
}

export function normalizeGenerateResponse(
  data: GenerateResponsePayload,
  fallbackText?: string,
  options?: { includeWordLevelSrt?: boolean }
): GenerateResponsePayload {
  const durationMs =
    typeof data.durationMs === 'number' && data.durationMs > 0
      ? Math.round(data.durationMs)
      : Math.max(200, Math.round((data.durationEstimateSec || 1) * 1000));

  let wordTimings = normalizeWordTimings(data.wordTimings);
  let timingSource = data.timingSource;
  let timingConfidence = data.timingConfidence;

  if (wordTimings.length === 0 && fallbackText && fallbackText.trim().length > 0) {
    const fallbackAligned = alignWordsToEnvelope(fallbackText, durationMs, data.speechEnvelope);
    wordTimings = fallbackAligned.wordTimings;
    timingSource = timingSource || fallbackAligned.timingSource;
    timingConfidence =
      typeof timingConfidence === 'number' ? timingConfidence : fallbackAligned.timingConfidence;
  }

  const durationSeconds = durationMs / 1000;

  const waveformPeaks =
    Array.isArray(data.waveformPeaks) && data.waveformPeaks.length > 0
      ? data.waveformPeaks.map((p) => Number(Math.max(0.04, Math.min(1, Number(p) || 0.04)).toFixed(3)))
      : buildFallbackWaveformPeaks(wordTimings, durationSeconds, 120);

  const wordSrt =
    data.wordSrt ||
    (options?.includeWordLevelSrt && wordTimings.length > 0
      ? generateWordLevelSrt(wordTimings)
      : undefined);

  return {
    ...data,
    durationMs,
    voiceUsed: data.voiceUsed || data.voiceName,
    timingSource: timingSource || (wordTimings.length > 0 ? 'forced_alignment' : 'estimated'),
    timingConfidence:
      typeof timingConfidence === 'number'
        ? timingConfidence
        : wordTimings.length > 0
          ? 0.84
          : 0.45,
    wordTimings,
    ...(wordSrt ? { wordSrt } : {}),
    waveformPeaks,
  };
}

function buildClientError(
  data: { error?: string; message?: string; error_code?: string; retryAfterSeconds?: number },
  fallbackMsg: string
): Error {
  const baseMsg = data.error || data.message || fallbackMsg;
  if (data.error_code === 'RESOURCE_EXHAUSTED' && typeof data.retryAfterSeconds === 'number') {
    const mins = Math.max(1, Math.ceil(data.retryAfterSeconds / 60));
    const err = new Error(`${baseMsg} (RESOURCE_EXHAUSTED · retry in ~${mins}m)`) as Error & {
      error_code?: string;
      retryAfterSeconds?: number;
    };
    err.error_code = data.error_code;
    err.retryAfterSeconds = data.retryAfterSeconds;
    return err;
  }
  const err = new Error(baseMsg) as Error & { error_code?: string };
  if (data.error_code) err.error_code = data.error_code;
  return err;
}

export async function generate(
  payload: GenerateRequestPayload,
  fetchImpl: typeof fetch = fetch
): Promise<GenerateResponsePayload> {
  const validation = validateGeneratePayload(payload);
  if (!validation.valid) {
    throw new Error(validation.error || 'Invalid speech generation parameters.');
  }

  const response = await fetchImpl('/api/tts/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = (await response.json()) as GenerateResponsePayload & {
    error?: string;
    message?: string;
    error_code?: string;
    retryAfterSeconds?: number;
  };
  if (!response.ok || !data.audioBase64) {
    throw buildClientError(data, 'Speech generation failed.');
  }

  const fallbackText =
    payload.mode === 'multi'
      ? payload.formattedScript?.trim()
        ? parseScreenplayScript(payload.formattedScript)
            .dialogueLines.filter((l) => (l.type || 'dialogue') === 'dialogue')
            .map((l) => l.text)
            .join(' ')
        : Array.isArray(payload.dialogueLines)
          ? payload.dialogueLines
              .filter((l) => (l.type || 'dialogue') === 'dialogue')
              .map((l) => l.text)
              .join(' ')
          : payload.text
      : payload.text;

  return normalizeGenerateResponse(data, fallbackText, {
    includeWordLevelSrt: payload.includeWordLevelSrt,
  });
}

export const generateSpeech = generate;

export async function parseScreenplayRemote(
  formattedScript: string,
  fetchImpl: typeof fetch = fetch
): Promise<ParsedScreenplayResult> {
  try {
    const response = await fetchImpl('/api/screenplay/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ formattedScript }),
    });
    if (response.ok) {
      return (await response.json()) as ParsedScreenplayResult;
    }
  } catch {
    // Offline fallback uses identical shared screenplayParser locally
  }
  return parseScreenplayScript(formattedScript);
}

export async function regenerateTakeClient(
  params: {
    sceneId?: string;
    clipId?: string;
    takeId: string;
    text?: string;
    direction?: string;
    voiceId?: string;
    speed?: number;
    rebuildMaster?: boolean;
  },
  fetchImpl: typeof fetch = fetch
): Promise<GenerateResponsePayload> {
  const response = await fetchImpl('/api/tts/takes/regenerate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });

  const data = (await response.json()) as GenerateResponsePayload & {
    error?: string;
    message?: string;
    error_code?: string;
    retryAfterSeconds?: number;
  };
  if (!response.ok || !data.audioBase64) {
    throw buildClientError(data, 'Take regeneration failed.');
  }

  return normalizeGenerateResponse(data, params.text);
}

export async function regenerateSegment(
  params: {
    clipId: string;
    segmentIndex: number;
    text: string;
    voiceId?: string;
    stylePrompt?: string;
    speed?: number;
  },
  fetchImpl: typeof fetch = fetch
): Promise<GenerateResponsePayload> {
  const response = await fetchImpl('/api/tts/segments/regenerate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });

  const data = (await response.json()) as GenerateResponsePayload & {
    error?: string;
    message?: string;
    error_code?: string;
    retryAfterSeconds?: number;
  };
  if (!response.ok || !data.audioBase64) {
    throw buildClientError(data, 'Segment regeneration failed.');
  }

  return normalizeGenerateResponse(data, params.text);
}
