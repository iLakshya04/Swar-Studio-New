import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { VOICE_PRESETS } from '../data/voices';
import {
  applyPronunciationRules,
  getEmotionStyleHint,
  splitScriptIntoSegments,
  stripInlinePerformanceTags,
} from '../utils/pronunciationAndEmotion';
import {
  buildStyleInstruction,
  clampSpeed,
  countWordsAndChars,
  selectTtsModel,
  splitLongScriptIntoChunkPlans,
  validateGeneratePayload,
} from '../utils/speechLogic';
import {
  alignWordsToEnvelope,
  alignWordsToWavPcm,
  generateSubtitles,
  generateWordLevelSrt,
} from '../utils/subtitleGenerator';
import type {
  AudioFormat,
  ChannelCount,
  CharacterVoiceProfile,
  DialogueLine,
  DialoguePacingReport,
  EngineTier,
  GenerateRequestPayload,
  GenerateResponsePayload,
  LanguageMode,
  MasteringPreset,
  MultiSpeechOutputMode,
  PitchRegister,
  PrebuiltVoiceName,
  SampleRateHz,
  SceneTimelineEntry,
  SceneTimelineManifest,
  SpeakerConfig,
  SpeechSegmentMeta,
  SynthesizedTakeRecord,
  TakeStatus,
  TimingSource,
  WordTiming,
} from '../types';
import { analyzeDialoguePacing, parseScreenplayScript } from '../utils/screenplayParser';
import { createAsyncConcurrencyLimiter } from './ffmpegBinary';
import {
  getGeminiApiKeys,
  getGeminiClientForKey,
  getOrderedGeminiPool,
  isInvalidApiKeyError,
} from './geminiKeyPool';
import {
  synthesizeKeylessEdgeNeuralTts,
  synthesizeKeylessGoogleTts,
  synthesizeKeylessNeuralTts,
  translateScriptKeyless,
} from './keylessTts';
import {
  InputValidationError,
  QuotaExhaustedError,
  extractRetryAfterSeconds,
  getModelCooldownRemainingSec,
  isModelOnCooldown,
  isQuotaOrRateError,
  mapApiError,
  markModelCooldown,
} from './quotaError';
import {
  addClipToProject,
  getClipAudioBuffer,
  getClipRecord,
  getSceneRecord,
  listPronunciations,
  saveSceneRecord,
  saveStoredClip,
} from './studioStore';
import {
  encodeWavBuffer,
  extractSpeechEnvelope,
  extractWaveformPeaks,
  parseWavBuffer,
  processWavAudio,
  resampleMonoPcm,
  stitchSceneTimelineWav,
  stitchWavBuffers,
  toChannelCount,
  toMonoPcm,
  transcodeWavToFormat,
  type SceneTimelineStitchItem,
} from './wavAudio';

export { InputValidationError, QuotaExhaustedError, mapApiError };

const providerCallLimiter = createAsyncConcurrencyLimiter(2);

function sanitizeDownloadFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'svara-clip.wav';
}

function getProviderFamily(
  modelUsed: string
): 'gemini' | 'openai' | 'elevenlabs' | 'keyless:edge' | 'keyless:neural' | 'keyless:google' {
  if (modelUsed.startsWith('keyless:edge')) return 'keyless:edge';
  if (modelUsed.startsWith('keyless:neural')) return 'keyless:neural';
  if (modelUsed.startsWith('keyless:')) return 'keyless:google';
  if (modelUsed.startsWith('openai:')) return 'openai';
  if (modelUsed.startsWith('elevenlabs:')) return 'elevenlabs';
  return 'gemini';
}

export function getClip(id: string) {
  return getClipAudioBuffer(id, false);
}

export function getGeminiClientOptional(): GoogleGenAI | null {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    return null;
  }
  return getGeminiClientForKey(keys[0]);
}

export function getGeminiClient(): GoogleGenAI {
  const client = getGeminiClientOptional();
  if (!client) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add GEMINI_API_KEY (or GEMINI_API_KEYS) in Settings > Secrets.'
    );
  }
  return client;
}

// Short-lived cache of synthesized chunks so partial multi-chunk failures can resume without re-calling completed chunks
const chunkSynthesisCache = new Map<
  string,
  { buffer: Buffer; actualModel: string; createdAt: number }
>();
const MAX_CHUNK_CACHE = 80;

function makeChunkCacheKey(params: {
  voiceId?: string;
  voiceName: string;
  language?: LanguageMode;
  pitchRegister?: PitchRegister;
  speed?: number;
  modelTier?: EngineTier;
  styleInstruction: string;
  text: string;
  seed?: number;
}): string {
  return crypto
    .createHash('sha1')
    .update(
      `${params.modelTier ?? ''}|${params.voiceId ?? ''}|${params.voiceName}|${params.language ?? ''}|${params.pitchRegister ?? ''}|${params.speed ?? 1}|${params.styleInstruction}|${params.seed ?? ''}|${params.text}`
    )
    .digest('hex');
}

function saveChunkToCache(key: string, buffer: Buffer, actualModel: string): void {
  chunkSynthesisCache.set(key, { buffer, actualModel, createdAt: Date.now() });
  if (chunkSynthesisCache.size > MAX_CHUNK_CACHE) {
    const oldestKey = chunkSynthesisCache.keys().next().value;
    if (oldestKey) chunkSynthesisCache.delete(oldestKey);
  }
}

const GEMINI_STANDARD_CHAIN = [
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
  'gemini-3.8-flash-tts',
  'gemini-2.5-pro-preview-tts',
] as const;

const GEMINI_EXPRESSIVE_CHAIN = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts',
] as const;

const KEYLESS_CHAIN = ['keyless:edge-neural', 'keyless:neural-tts', 'keyless:google-tts'] as const;

function buildCandidateChain(
  preferredModel: string,
  modelTier: EngineTier,
  hasGemini: boolean
): string[] {
  if (modelTier === 'keyless') {
    return [...KEYLESS_CHAIN];
  }

  const ordered: string[] = [];
  if (hasGemini) {
    const baseList: string[] =
      modelTier === 'expressive'
        ? [...GEMINI_EXPRESSIVE_CHAIN]
        : [...GEMINI_STANDARD_CHAIN];
    ordered.push(preferredModel, ...baseList.filter((m) => m !== preferredModel));
  }
  if (process.env.OPENAI_API_KEY?.trim()) {
    ordered.push('openai:gpt-4o-mini-tts');
  }
  if (process.env.ELEVENLABS_API_KEY?.trim()) {
    ordered.push('elevenlabs:eleven_multilingual_v2');
  }
  // Always append keyless unlimited providers so generation succeeds without API keys or quota
  for (const keylessModel of KEYLESS_CHAIN) {
    if (!ordered.includes(keylessModel)) {
      ordered.push(keylessModel);
    }
  }
  return ordered;
}

function isModelNotFoundOrUnsupported(err: unknown): boolean {
  const obj = err as { status?: number; code?: number; message?: string };
  const msg = String(obj?.message || '').toLowerCase();
  const status = obj?.status ?? obj?.code;
  return (
    status === 404 ||
    msg.includes('not found') ||
    msg.includes('is not supported') ||
    msg.includes('unknown model') ||
    msg.includes('model_not_found')
  );
}

async function callGeminiSingleTtsModel(params: {
  ai: GoogleGenAI;
  model: string;
  text: string;
  voiceName: PrebuiltVoiceName;
  styleInstruction: string;
  seed?: number;
}): Promise<Buffer> {
  const config: Record<string, unknown> = {
    responseModalities: ['AUDIO'],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: params.voiceName },
      },
    },
  };
  if (typeof params.seed === 'number' && Number.isFinite(params.seed)) {
    config.seed = Math.round(params.seed);
  }

  const isGemini25 = params.model.startsWith('gemini-2.5');
  const cleanText = params.text.trim();
  const partPayload = isGemini25
    ? {
        text: params.styleInstruction
          ? `Deliver with the following style (${params.styleInstruction}): ${cleanText}`
          : cleanText,
      }
    : {
        text: cleanText,
        speechMetadata: {
          style: params.styleInstruction || 'Natural, clear voice delivery',
        },
      };

  const response = await params.ai.models.generateContent({
    model: params.model,
    contents: [{ role: 'user', parts: [partPayload] }],
    config,
  });

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const audioPart = parts.find((p) => p.inlineData?.data);
  const base64Audio = audioPart?.inlineData?.data;
  if (!base64Audio) {
    const err = new Error(
      `Model ${params.model} did not return audio data.`
    ) as Error & { status?: number };
    err.status = 502;
    throw err;
  }

  const rawBuf = Buffer.from(base64Audio, 'base64');
  // Ensure RIFF WAV header (Gemini 2.5 preview TTS sometimes returns raw L16 PCM)
  if (rawBuf.length >= 4 && rawBuf.toString('ascii', 0, 4) === 'RIFF') {
    return rawBuf;
  }
  const pcm16 = new Int16Array(
    rawBuf.buffer,
    rawBuf.byteOffset,
    Math.floor(rawBuf.byteLength / 2)
  );
  return encodeWavBuffer(pcm16, 24000, 1);
}

function mapVoiceToOpenAi(voiceName: PrebuiltVoiceName): string {
  switch (voiceName) {
    case 'Charon':
      return 'onyx';
    case 'Fenrir':
      return 'ash';
    case 'Puck':
      return 'echo';
    case 'Zephyr':
      return 'nova';
    case 'Kore':
    default:
      return 'coral';
  }
}

async function callOpenAiTts(params: {
  text: string;
  voiceName: PrebuiltVoiceName;
  styleInstruction: string;
}): Promise<Buffer> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error('OPENAI_API_KEY not configured');

  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini-tts',
      voice: mapVoiceToOpenAi(params.voiceName),
      input: params.text.trim(),
      instructions: params.styleInstruction || undefined,
      response_format: 'wav',
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const retryHeader = res.headers.get('retry-after');
    const err = new Error(`OpenAI TTS failed (${res.status}): ${errBody}`) as Error & {
      status?: number;
      retryAfterSeconds?: number;
    };
    err.status = res.status;
    if (retryHeader) err.retryAfterSeconds = Number(retryHeader);
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
}

async function callElevenLabsTts(params: {
  text: string;
  voiceName: PrebuiltVoiceName;
}): Promise<Buffer> {
  const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
  if (!apiKey) throw new Error('ELEVENLABS_API_KEY not configured');

  // Built-in default ElevenLabs voices mapped by gender/register
  const voiceId =
    params.voiceName === 'Charon' || params.voiceName === 'Fenrir'
      ? 'pNInz6obpgDQGcFmaJgB' // Adam
      : params.voiceName === 'Puck'
        ? 'TxGEqnHWrfWFTfGW9XjX' // Josh
        : '21m00Tcm4TlvDq8ikWAM'; // Rachel

  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=pcm_24000`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: params.text.trim(),
        model_id: 'eleven_multilingual_v2',
      }),
    }
  );

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const retryHeader = res.headers.get('retry-after');
    const err = new Error(`ElevenLabs TTS failed (${res.status}): ${errBody}`) as Error & {
      status?: number;
      retryAfterSeconds?: number;
    };
    err.status = res.status;
    if (retryHeader) err.retryAfterSeconds = Number(retryHeader);
    throw err;
  }
  const pcmBuf = Buffer.from(await res.arrayBuffer());
  const pcm16 = new Int16Array(
    pcmBuf.buffer,
    pcmBuf.byteOffset,
    Math.floor(pcmBuf.byteLength / 2)
  );
  return encodeWavBuffer(pcm16, 24000, 1);
}

async function synthesizeSingleChunkAcrossProviders(params: {
  ai: GoogleGenAI | null;
  preferredModel: string;
  modelTier: EngineTier;
  text: string;
  voiceId?: string;
  voiceName: PrebuiltVoiceName;
  language?: LanguageMode;
  pitchRegister?: PitchRegister;
  speed?: number;
  styleInstruction: string;
  seed?: number;
  useChunkCache?: boolean;
}): Promise<{ buffer: Buffer; actualModel: string }> {
  if (params.useChunkCache) {
    const key = makeChunkCacheKey(params);
    const cached = chunkSynthesisCache.get(key);
    if (cached) {
      return { buffer: cached.buffer, actualModel: cached.actualModel };
    }
  }

  const orderedPool = getOrderedGeminiPool(true);
  const hasGemini = orderedPool.length > 0 || Boolean(params.ai);
  const candidates = buildCandidateChain(params.preferredModel, params.modelTier, hasGemini);
  const attemptedModels: string[] = [];
  let sawQuota = false;
  let maxRetryAfter = 0;
  let lastNonQuotaError: unknown = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const isGeminiCandidate =
      !candidate.startsWith('keyless:') &&
      !candidate.startsWith('openai:') &&
      !candidate.startsWith('elevenlabs:');

    if (isGeminiCandidate) {
      const poolToTry =
        orderedPool.length > 0
          ? orderedPool
          : params.ai
            ? [{ keyIndex: 0, client: params.ai, cooldownPrefix: 'key#0' }]
            : [];

      if (poolToTry.length === 0) {
        continue;
      }

      let modelUnsupported = false;
      for (let k = 0; k < poolToTry.length; k += 1) {
        const entry = poolToTry[k];
        const cooldownKey = `${entry.cooldownPrefix}:${candidate}`;
        const keyInvalidCooldown = `${entry.cooldownPrefix}:invalid`;

        if (isModelOnCooldown(keyInvalidCooldown)) {
          continue;
        }
        if (isModelOnCooldown(cooldownKey)) {
          attemptedModels.push(candidate);
          sawQuota = true;
          maxRetryAfter = Math.max(maxRetryAfter, getModelCooldownRemainingSec(cooldownKey));
          continue;
        }

        attemptedModels.push(candidate);
        try {
          const buffer = await providerCallLimiter(() =>
            callGeminiSingleTtsModel({
              ai: entry.client,
              model: candidate,
              text: params.text,
              voiceName: params.voiceName,
              styleInstruction: params.styleInstruction,
              seed: params.seed,
            })
          );

          if (params.useChunkCache) {
            const key = makeChunkCacheKey(params);
            saveChunkToCache(key, buffer, candidate);
          }
          return { buffer, actualModel: candidate };
        } catch (err) {
          if (isQuotaOrRateError(err)) {
            sawQuota = true;
            const retrySec = extractRetryAfterSeconds(err);
            maxRetryAfter = Math.max(maxRetryAfter, retrySec);
            markModelCooldown(cooldownKey, retrySec);
            continue;
          }
          if (isInvalidApiKeyError(err)) {
            lastNonQuotaError = err;
            markModelCooldown(keyInvalidCooldown, 3600);
            continue;
          }
          if (isModelNotFoundOrUnsupported(err)) {
            lastNonQuotaError = err;
            modelUnsupported = true;
            break;
          }
          lastNonQuotaError = err;
          const errStatus = (err as { status?: number })?.status;
          if (i < candidates.length - 1 && (errStatus === 400 || errStatus === 502 || errStatus === 503)) {
            break;
          }
          if (k < poolToTry.length - 1) {
            continue;
          }
          throw err;
        }
      }

      if (modelUnsupported) {
        continue;
      }
      continue;
    }

    if (isModelOnCooldown(candidate)) {
      attemptedModels.push(candidate);
      sawQuota = true;
      maxRetryAfter = Math.max(maxRetryAfter, getModelCooldownRemainingSec(candidate));
      continue;
    }

    attemptedModels.push(candidate);
    try {
      const buffer = await providerCallLimiter(async () => {
        if (candidate === 'keyless:edge-neural') {
          return synthesizeKeylessEdgeNeuralTts({
            text: params.text,
            voiceId: params.voiceId,
            voiceName: params.voiceName,
            language: params.language,
            pitchRegister: params.pitchRegister,
            speed: params.speed,
          });
        }
        if (candidate === 'keyless:neural-tts') {
          return synthesizeKeylessNeuralTts({
            text: params.text,
            voiceId: params.voiceId,
            voiceName: params.voiceName,
            language: params.language,
            pitchRegister: params.pitchRegister,
            speed: params.speed,
          });
        }
        if (candidate === 'keyless:google-tts') {
          return synthesizeKeylessGoogleTts({
            text: params.text,
            voiceId: params.voiceId,
            voiceName: params.voiceName,
            language: params.language,
            pitchRegister: params.pitchRegister,
            speed: params.speed,
          });
        }
        if (candidate === 'openai:gpt-4o-mini-tts') {
          return callOpenAiTts({
            text: params.text,
            voiceName: params.voiceName,
            styleInstruction: params.styleInstruction,
          });
        }
        if (candidate === 'elevenlabs:eleven_multilingual_v2') {
          return callElevenLabsTts({
            text: params.text,
            voiceName: params.voiceName,
          });
        }
        const noAiErr = new Error('Unknown TTS provider candidate') as Error & { status?: number };
        noAiErr.status = 503;
        throw noAiErr;
      });

      if (params.useChunkCache) {
        const key = makeChunkCacheKey(params);
        saveChunkToCache(key, buffer, candidate);
      }
      return { buffer, actualModel: candidate };
    } catch (err) {
      if (isQuotaOrRateError(err)) {
        sawQuota = true;
        const retrySec = extractRetryAfterSeconds(err);
        maxRetryAfter = Math.max(maxRetryAfter, retrySec);
        markModelCooldown(candidate, retrySec);
        continue;
      }

      if (isModelNotFoundOrUnsupported(err)) {
        lastNonQuotaError = err;
        continue;
      }

      lastNonQuotaError = err;
      const errStatus = (err as { status?: number })?.status;
      if (
        i < candidates.length - 1 &&
        (candidate.startsWith('keyless:') || errStatus === 400 || errStatus === 502 || errStatus === 503)
      ) {
        continue;
      }
      throw err;
    }
  }

  if (sawQuota) {
    throw new QuotaExhaustedError({
      attemptedModels,
      retryAfterSeconds: maxRetryAfter || 3600,
    });
  }

  if (lastNonQuotaError) {
    throw lastNonQuotaError;
  }

  throw new QuotaExhaustedError({
    attemptedModels,
    retryAfterSeconds: 3600,
  });
}

async function generateTextWithFallback(params: {
  ai: GoogleGenAI;
  primaryModel: string;
  fallbackModel?: string;
  contents: unknown;
  config?: Record<string, unknown>;
}) {
  const models = [params.primaryModel, params.fallbackModel || 'gemini-2.5-flash'].filter(
    (m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx
  );

  const orderedPool = getOrderedGeminiPool(true);
  const poolToTry =
    orderedPool.length > 0
      ? orderedPool
      : [{ keyIndex: 0, client: params.ai, cooldownPrefix: 'key#0' }];

  const attemptedModels: string[] = [];
  let sawQuota = false;
  let maxRetryAfter = 0;
  let lastError: unknown;

  for (const model of models) {
    for (let k = 0; k < poolToTry.length; k += 1) {
      const entry = poolToTry[k];
      const cooldownKey = `${entry.cooldownPrefix}:${model}`;
      const keyInvalidCooldown = `${entry.cooldownPrefix}:invalid`;

      if (isModelOnCooldown(keyInvalidCooldown)) {
        continue;
      }
      if (isModelOnCooldown(cooldownKey)) {
        attemptedModels.push(model);
        sawQuota = true;
        maxRetryAfter = Math.max(maxRetryAfter, getModelCooldownRemainingSec(cooldownKey));
        continue;
      }

      attemptedModels.push(model);
      try {
        return await entry.client.models.generateContent({
          model,
          contents: params.contents as never,
          config: params.config as never,
        });
      } catch (err) {
        if (isQuotaOrRateError(err)) {
          sawQuota = true;
          const retrySec = extractRetryAfterSeconds(err);
          maxRetryAfter = Math.max(maxRetryAfter, retrySec);
          markModelCooldown(cooldownKey, retrySec);
          continue;
        }
        if (isInvalidApiKeyError(err)) {
          lastError = err;
          markModelCooldown(keyInvalidCooldown, 3600);
          continue;
        }
        lastError = err;
        if (isModelNotFoundOrUnsupported(err)) {
          break;
        }
        if (k < poolToTry.length - 1) {
          continue;
        }
        throw err;
      }
    }
  }

  if (sawQuota) {
    throw new QuotaExhaustedError({
      attemptedModels,
      retryAfterSeconds: maxRetryAfter || 3600,
    });
  }
  throw lastError || new Error('Text model call failed.');
}

export async function synthesizeSpeech(
  payload: Partial<GenerateRequestPayload>
): Promise<GenerateResponsePayload> {
  const validation = validateGeneratePayload(payload);
  if (!validation.valid) {
    throw new InputValidationError(validation.error || 'Invalid synthesis payload.');
  }

  const mode = payload.mode === 'multi' ? 'multi' : 'single';
  const language: LanguageMode = payload.language || 'en';
  const modelTier: EngineTier =
    payload.modelTier === 'expressive' || payload.modelTier === 'keyless'
      ? payload.modelTier
      : 'standard';
  const speed = clampSpeed(typeof payload.speed === 'number' ? payload.speed : 1.0);
  const pitchRegister = payload.pitchRegister || 'balanced';
  const emotionIntensity = payload.emotionIntensity || 'natural';

  const format: AudioFormat = payload.format || 'wav';
  const targetSampleRate: SampleRateHz = payload.sampleRate || 48000;
  const targetChannels: ChannelCount = payload.channels === 2 ? 2 : 1;
  const normalize = payload.normalize ?? true;
  const trimSilence = payload.trimSilence ?? true;
  const masteringPreset: MasteringPreset = payload.masteringPreset || 'none';
  const bitrateKbps = payload.bitrateKbps || 192;

  const activePronunciations =
    payload.applyPronunciations === false
      ? []
      : payload.pronunciationRules ?? listPronunciations();

  const resolvedVoicePreset =
    VOICE_PRESETS.find((v) => v.id === payload.voiceId) ??
    VOICE_PRESETS.find((v) => v.baseVoice === payload.voiceName) ??
    VOICE_PRESETS[0];

  const voiceId = resolvedVoicePreset.id;
  const voiceName = payload.voiceName || resolvedVoicePreset.baseVoice;
  const voiceDisplayName = payload.customVoiceDescription?.trim()
    ? `Custom (${voiceName})`
    : `${resolvedVoicePreset.name} (${resolvedVoicePreset.roleTitle})`;

  let actualModelUsed: string = selectTtsModel({
    mode,
    modelTier,
    text: payload.text || '',
    customVoiceDescription: payload.customVoiceDescription,
    dialogueLines: payload.dialogueLines,
  });

  const ai = getGeminiClientOptional();
  const appliedPronunciations = new Set<string>();

  let rawMasterWav: Buffer | undefined;
  let displayTextForCaptions = '';
  let segmentsMeta: SpeechSegmentMeta[] | undefined;
  let stemsMeta: Array<{ speaker: string; clipId: string; audioUrl: string; durationMs: number }> | undefined;
  let alignedWordsFromSegments: WordTiming[] | undefined;
  let segmentTimingConfidence: number | undefined;

  let multiTakesMeta: SynthesizedTakeRecord[] | undefined;
  let multiTimelineManifest: SceneTimelineManifest | undefined;
  let multiPacingReport: DialoguePacingReport | undefined;
  let multiDialogueMasterMeta: GenerateResponsePayload['dialogueMaster'] | undefined;
  let multiSceneMasterMeta: GenerateResponsePayload['sceneMaster'] | undefined;
  let resolvedSceneId = payload.sceneId?.trim() || 'scene_01';
  let resolvedOutputMode: MultiSpeechOutputMode = payload.outputMode || 'both';

  if (mode === 'multi') {
    let rawLines: DialogueLine[] = [...(payload.dialogueLines ?? [])];
    let sceneMood: string | undefined;
    let sceneAmbience: string | undefined;
    const speakerMap = new Map<string, SpeakerConfig>();

    if (payload.formattedScript && payload.formattedScript.trim().length > 0) {
      const parsedScript = parseScreenplayScript(payload.formattedScript);
      if (parsedScript.errors.length > 0) {
        throw new InputValidationError(parsedScript.errors.join(' '));
      }
      resolvedSceneId = payload.sceneId?.trim() || parsedScript.sceneId || 'scene_01';
      sceneMood = parsedScript.mood;
      sceneAmbience = parsedScript.ambience;
      rawLines = parsedScript.dialogueLines;
      for (const sp of parsedScript.speakers) {
        const key = sp.id || sp.name.toLowerCase();
        speakerMap.set(key, sp);
      }
    }

    if (payload.speakerList?.length) {
      payload.speakerList.forEach((sp, idx) => {
        const key = sp.id || String.fromCharCode(65 + idx);
        const prev = speakerMap.get(key);
        speakerMap.set(key, prev ? { ...prev, ...sp, id: key } : { ...sp, id: key });
      });
    } else if (payload.speakers) {
      Object.entries(payload.speakers).forEach(([k, sp]) => {
        if (!sp) return;
        const prev = speakerMap.get(k);
        speakerMap.set(k, prev ? { ...prev, ...sp, id: k } : { ...sp, id: k });
      });
    }

    // Also attach explicit CharacterVoiceProfile overrides if supplied
    const profileById = new Map<string, CharacterVoiceProfile>();
    for (const vp of payload.voiceProfiles ?? []) {
      profileById.set(vp.id, vp);
    }

    // Validate duplicate explicit takeIds before synthesizing
    const seenTakeIds = new Set<string>();
    const dialogueOnlyLines = rawLines.filter(
      (l) => (l.type || 'dialogue') === 'dialogue' && l.text.trim().length > 0
    );
    if (dialogueOnlyLines.length === 0) {
      throw new InputValidationError(
        'Enter at least one non-empty dialogue turn before synthesizing multi-speaker audio.'
      );
    }
    for (const line of dialogueOnlyLines) {
      if (line.takeId?.trim()) {
        const cleanTake = line.takeId.trim();
        if (seenTakeIds.has(cleanTake)) {
          throw new InputValidationError(`Duplicate takeId '${cleanTake}' in screenplay.`);
        }
        seenTakeIds.add(cleanTake);
      }
    }

    const activeSpeakers = Array.from(speakerMap.values());
    multiPacingReport = analyzeDialoguePacing(rawLines, activeSpeakers);

    displayTextForCaptions = dialogueOnlyLines
      .map((l) => `${speakerMap.get(l.speakerKey)?.name || l.speakerKey}: ${stripInlinePerformanceTags(l.text)}`)
      .join(' ');

    // Build locked CharacterVoiceProfile map
    const voiceProfilesMap = new Map<string, CharacterVoiceProfile>();
    for (const [key, sp] of speakerMap.entries()) {
      const explicitProfile = sp.voiceProfileId ? profileById.get(sp.voiceProfileId) : undefined;
      const preset = VOICE_PRESETS.find((v) => v.id === (explicitProfile?.voiceId || sp.voiceId)) ?? VOICE_PRESETS[0];
      voiceProfilesMap.set(key, {
        id: explicitProfile?.id || sp.voiceProfileId || `vp_${key}_${preset.id}`,
        characterName: sp.name,
        voiceId: preset.id,
        baseVoice: explicitProfile?.baseVoice || sp.baseVoice || preset.baseVoice,
        preferredProvider: explicitProfile?.preferredProvider || sp.preferredProvider || 'auto',
        pitchRegister: explicitProfile?.pitchRegister || sp.pitchRegister || pitchRegister,
        speed: explicitProfile?.speed || sp.speed || speed,
        defaultStyle: explicitProfile?.defaultStyle || sp.style || preset.defaultStyle,
        seed: explicitProfile?.seed ?? sp.seed ?? payload.seed,
      });
    }

    const characterLockedProvider = new Map<string, string>();
    const dialogueOnlyWavBuffers: Buffer[] = [];
    const sceneStitchItems: SceneTimelineStitchItem[] = [];
    const takeRecordsDraft: Array<{
      line: DialogueLine;
      takeId: string;
      fileName: string;
      speaker: SpeakerConfig;
      profile: CharacterVoiceProfile;
      clipId: string;
      wavBuffer: Buffer;
      encodedBuffer?: Buffer;
      encodedFormat: AudioFormat;
      durationMs: number;
      modelUsed: string;
      wordTimings: WordTiming[];
      timingSource: TimingSource;
      timingConfidence: number;
      status: TakeStatus;
      consistencyWarning?: string;
      cleanDisplayText: string;
    }> = [];
    const speakerBuckets = new Map<string, Buffer[]>();

    let dialogueTurnOrdinal = 0;
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const line = rawLines[idx];
      const itemType = line.type || 'dialogue';

      if (itemType === 'pause') {
        const pauseSec = Math.max(0.2, Math.min(30, Number(line.pauseSeconds) || 1.0));
        sceneStitchItems.push({ type: 'silence', durationMs: Math.round(pauseSec * 1000) });
        continue;
      }
      if (itemType === 'action') {
        continue;
      }
      if (!line.text.trim()) {
        continue;
      }

      dialogueTurnOrdinal += 1;
      const sp: SpeakerConfig = speakerMap.get(line.speakerKey) || {
        id: line.speakerKey,
        name: line.speakerKey,
        voiceId: 'vikram',
        baseVoice: 'Puck' as PrebuiltVoiceName,
        style: 'Conversational speaker',
      };
      const profile = voiceProfilesMap.get(line.speakerKey) || {
        id: `vp_${line.speakerKey}_${sp.voiceId}`,
        characterName: sp.name,
        voiceId: sp.voiceId,
        baseVoice: sp.baseVoice || 'Puck',
        preferredProvider: sp.preferredProvider || 'auto',
        pitchRegister: sp.pitchRegister || pitchRegister,
        speed: sp.speed || speed,
        defaultStyle: sp.style || 'Conversational speaker',
        seed: sp.seed ?? payload.seed,
      };
      if (!voiceProfilesMap.has(line.speakerKey)) {
        voiceProfilesMap.set(line.speakerKey, profile);
      }

      const rawTakeId =
        line.takeId?.trim() ||
        `${resolvedSceneId}_${line.speakerKey.toLowerCase()}_${String(dialogueTurnOrdinal).padStart(2, '0')}`;
      const takeId = sanitizeDownloadFilename(rawTakeId.replace(/\.wav$/i, ''));
      const takeExt: AudioFormat = format;
      const takeFileName = `${takeId}.${takeExt}`;

      const cleanDisplayText = stripInlinePerformanceTags(line.text.trim());
      const pron = applyPronunciationRules(line.text.trim(), activePronunciations, language);
      pron.appliedTerms.forEach((t) => appliedPronunciations.add(t));

      const actingDirection = line.direction?.trim() || getEmotionStyleHint(line.emotion);
      const effectiveTakeSpeed = clampSpeed(profile.speed || speed);
      const effectiveRegister = profile.pitchRegister || pitchRegister;
      const styleInstruction = buildStyleInstruction({
        language,
        stylePrompt: profile.defaultStyle || sp.style || 'Conversational dialogue',
        speed: effectiveTakeSpeed,
        pitchRegister: effectiveRegister,
        emotionIntensity,
        expressiveControls: payload.expressiveControls,
        pronunciationPrompt: pron.pronunciationPrompt,
        emotionHint: actingDirection,
      });

      const chunkTier: EngineTier =
        profile.preferredProvider === 'keyless' ? 'keyless' : modelTier;
      const chunkPreferred =
        chunkTier === 'keyless'
          ? language === 'en'
            ? 'keyless:neural-tts'
            : 'keyless:google-tts'
          : actualModelUsed;

      const turnResult = await synthesizeSingleChunkAcrossProviders({
        ai,
        preferredModel: chunkPreferred,
        modelTier: chunkTier,
        text: pron.ttsText,
        voiceId: profile.voiceId,
        voiceName: profile.baseVoice,
        language,
        pitchRegister: effectiveRegister,
        speed: effectiveTakeSpeed,
        styleInstruction,
        seed: profile.seed,
        useChunkCache: true,
      });
      actualModelUsed = turnResult.actualModel;

      // Voice Consistency Guard per CharacterVoiceProfile
      const family = getProviderFamily(turnResult.actualModel);
      const baselineFamily = characterLockedProvider.get(line.speakerKey);
      let takeStatus: TakeStatus = 'complete';
      let consistencyWarning: string | undefined;
      if (!baselineFamily) {
        characterLockedProvider.set(line.speakerKey, family);
      } else if (baselineFamily !== family) {
        consistencyWarning = `Voice consistency drift on "${profile.characterName}": baseline used ${baselineFamily}, take "${takeId}" used ${family}.`;
        if (payload.strictVoiceConsistency) {
          takeStatus = 'failed';
          throw new InputValidationError(`${consistencyWarning} Strict voice consistency aborted fallback.`);
        }
        takeStatus = 'needs_review';
      }

      const processedTake = processWavAudio(turnResult.buffer, {
        targetSampleRate,
        targetChannels,
        trimSilence: true,
        normalize,
        masteringPreset,
      });
      const parsedTakeWav = parseWavBuffer(processedTake.wavBuffer);
      const takeAlign = alignWordsToWavPcm(
        cleanDisplayText,
        parsedTakeWav.pcm,
        processedTake.sampleRate,
        processedTake.channels
      );

      const encodedTake = await transcodeWavToFormat(processedTake.wavBuffer, takeExt, bitrateKbps);
      const savedTakeClip = saveStoredClip({
        fileName: `${takeId}.${encodedTake.actualFormat}`,
        wavBuffer: processedTake.wavBuffer,
        encodedBuffer: encodedTake.actualFormat !== 'wav' ? encodedTake.buffer : undefined,
        format: encodedTake.actualFormat,
        mimeType: encodedTake.mimeType,
        sampleRate: processedTake.sampleRate,
        channels: processedTake.channels,
        durationMs: processedTake.durationMs,
        voiceId: profile.voiceId,
        voiceName: `${profile.characterName} (${profile.baseVoice})`,
        modelUsed: turnResult.actualModel,
        language,
        displayText: cleanDisplayText,
        stylePrompt: styleInstruction,
        speed: effectiveTakeSpeed,
        masteringPreset,
        timingSource: takeAlign.timingSource,
        timingConfidence: takeAlign.timingConfidence,
        wordTimings: takeAlign.wordTimings,
        phraseTimings: takeAlign.phraseTimings,
        speechEnvelope: processedTake.speechEnvelope,
        waveformPeaks: processedTake.waveformPeaks,
      });

      dialogueOnlyWavBuffers.push(processedTake.wavBuffer);
      sceneStitchItems.push({
        type: 'audio',
        wavBuffer: processedTake.wavBuffer,
        takeId,
      });

      const list = speakerBuckets.get(profile.characterName) ?? [];
      list.push(processedTake.wavBuffer);
      speakerBuckets.set(profile.characterName, list);

      takeRecordsDraft.push({
        line,
        takeId,
        fileName: `${takeId}.${encodedTake.actualFormat}`,
        speaker: sp,
        profile,
        clipId: savedTakeClip.id,
        wavBuffer: processedTake.wavBuffer,
        encodedBuffer: encodedTake.buffer,
        encodedFormat: encodedTake.actualFormat,
        durationMs: processedTake.durationMs,
        modelUsed: turnResult.actualModel,
        wordTimings: takeAlign.wordTimings,
        timingSource: takeAlign.timingSource,
        timingConfidence: takeAlign.timingConfidence,
        status: takeStatus,
        consistencyWarning,
        cleanDisplayText,
      });
    }

    // Build Dual Masters: Dialogue Master (speech turns only) & Scene Master (with exact PAUSE silence)
    const dialogueStitched = stitchWavBuffers(
      dialogueOnlyWavBuffers,
      135,
      targetSampleRate,
      targetChannels
    );
    const sceneStitched = stitchSceneTimelineWav(
      sceneStitchItems,
      targetSampleRate,
      targetChannels,
      130
    );

    // Save Dialogue Master & Scene Master clips so callers can download either anytime
    const encodedDialogueMaster = await transcodeWavToFormat(
      dialogueStitched.wavBuffer,
      format,
      bitrateKbps
    );
    const savedDialogueMaster = saveStoredClip({
      fileName: `${resolvedSceneId}_dialogue_master.${encodedDialogueMaster.actualFormat}`,
      wavBuffer: dialogueStitched.wavBuffer,
      encodedBuffer:
        encodedDialogueMaster.actualFormat !== 'wav' ? encodedDialogueMaster.buffer : undefined,
      format: encodedDialogueMaster.actualFormat,
      mimeType: encodedDialogueMaster.mimeType,
      sampleRate: targetSampleRate,
      channels: targetChannels,
      durationMs: dialogueStitched.durationMs,
      voiceId: 'multi-cast',
      voiceName: `Dialogue Master (${activeSpeakers.map((s) => s.name).join(', ')})`,
      modelUsed: actualModelUsed,
      language,
      displayText: displayTextForCaptions,
      masteringPreset,
      timingSource: 'forced_alignment',
      timingConfidence: 0.85,
      wordTimings: [],
      phraseTimings: [],
      speechEnvelope: dialogueStitched.speechEnvelope,
      waveformPeaks: dialogueStitched.waveformPeaks,
    });

    const encodedSceneMaster = await transcodeWavToFormat(
      sceneStitched.wavBuffer,
      format,
      bitrateKbps
    );
    const savedSceneMaster = saveStoredClip({
      fileName: `${resolvedSceneId}_scene_master.${encodedSceneMaster.actualFormat}`,
      wavBuffer: sceneStitched.wavBuffer,
      encodedBuffer:
        encodedSceneMaster.actualFormat !== 'wav' ? encodedSceneMaster.buffer : undefined,
      format: encodedSceneMaster.actualFormat,
      mimeType: encodedSceneMaster.mimeType,
      sampleRate: targetSampleRate,
      channels: targetChannels,
      durationMs: sceneStitched.durationMs,
      voiceId: 'multi-cast',
      voiceName: `Scene Master (${resolvedSceneId})`,
      modelUsed: actualModelUsed,
      language,
      displayText: displayTextForCaptions,
      masteringPreset,
      timingSource: 'forced_alignment',
      timingConfidence: 0.85,
      wordTimings: [],
      phraseTimings: [],
      speechEnvelope: sceneStitched.speechEnvelope,
      waveformPeaks: sceneStitched.waveformPeaks,
    });

    multiDialogueMasterMeta = {
      clipId: savedDialogueMaster.id,
      audioUrl: `/api/clips/${savedDialogueMaster.id}.${encodedDialogueMaster.actualFormat}?filename=${encodeURIComponent(`${resolvedSceneId}_dialogue_master.${encodedDialogueMaster.actualFormat}`)}`,
      downloadUrl: `/api/clips/${savedDialogueMaster.id}.${encodedDialogueMaster.actualFormat}?download=1&filename=${encodeURIComponent(`${resolvedSceneId}_dialogue_master.${encodedDialogueMaster.actualFormat}`)}`,
      durationMs: dialogueStitched.durationMs,
    };

    multiSceneMasterMeta = {
      clipId: savedSceneMaster.id,
      audioUrl: `/api/clips/${savedSceneMaster.id}.${encodedSceneMaster.actualFormat}?filename=${encodeURIComponent(`${resolvedSceneId}_scene_master.${encodedSceneMaster.actualFormat}`)}`,
      downloadUrl: `/api/clips/${savedSceneMaster.id}.${encodedSceneMaster.actualFormat}?download=1&filename=${encodeURIComponent(`${resolvedSceneId}_scene_master.${encodedSceneMaster.actualFormat}`)}`,
      durationMs: sceneStitched.durationMs,
    };

    // Build accurate Timeline Manifest & SynthesizedTakeRecord[] anchored to exact Scene Master offsets
    const audioOffsetByTakeId = new Map<string, { startMs: number; durationMs: number }>();
    const silenceOffsets = sceneStitched.offsets.filter((o) => o.type === 'silence');
    for (const off of sceneStitched.offsets) {
      if (off.type === 'audio' && off.takeId) {
        audioOffsetByTakeId.set(off.takeId, { startMs: off.startMs, durationMs: off.durationMs });
      }
    }

    const nowIso = new Date().toISOString();
    multiTakesMeta = [];
    alignedWordsFromSegments = [];
    segmentsMeta = [];
    let confTotal = 0;

    for (let tIdx = 0; tIdx < takeRecordsDraft.length; tIdx += 1) {
      const draft = takeRecordsDraft[tIdx];
      const off = audioOffsetByTakeId.get(draft.takeId) ?? {
        startMs: 0,
        durationMs: draft.durationMs,
      };
      confTotal += draft.timingConfidence;
      const takeAudioUrl = `/api/clips/${draft.clipId}.${draft.encodedFormat}?filename=${encodeURIComponent(draft.fileName)}`;
      const takeDownloadUrl = `/api/clips/${draft.clipId}.${draft.encodedFormat}?download=1&filename=${encodeURIComponent(draft.fileName)}`;

      multiTakesMeta.push({
        index: tIdx,
        takeId: draft.takeId,
        takeVersion: 1,
        previousVersions: [],
        fileName: draft.fileName,
        sceneId: resolvedSceneId,
        speakerKey: draft.line.speakerKey,
        speakerName: draft.profile.characterName,
        voiceProfileId: draft.profile.id,
        voiceId: draft.profile.voiceId,
        modelUsed: draft.modelUsed,
        direction: draft.line.direction || draft.line.emotion,
        text: draft.cleanDisplayText,
        clipId: draft.clipId,
        audioUrl: takeAudioUrl,
        downloadUrl: takeDownloadUrl,
        durationMs: off.durationMs,
        timelineStartMs: off.startMs,
        timingSource: draft.timingSource,
        timingConfidence: draft.timingConfidence,
        wordTimings: draft.wordTimings,
        status: draft.status,
        consistencyWarning: draft.consistencyWarning,
      });

      segmentsMeta.push({
        index: tIdx,
        text: `${draft.profile.characterName}: ${draft.cleanDisplayText}`,
        emotion: draft.line.direction || draft.line.emotion,
        clipId: draft.clipId,
        audioUrl: takeAudioUrl,
        durationMs: off.durationMs,
        startMs: off.startMs,
        endMs: off.startMs + off.durationMs,
      });

      for (const wt of draft.wordTimings) {
        const absStart = off.startMs + wt.startMs;
        const absEnd = off.startMs + wt.endMs;
        alignedWordsFromSegments.push({
          ...wt,
          segmentIndex: tIdx,
          emotion: draft.line.direction || draft.line.emotion,
          startMs: absStart,
          endMs: absEnd,
          startSeconds: Number((absStart / 1000).toFixed(3)),
          endSeconds: Number((absEnd / 1000).toFixed(3)),
        });
      }
    }
    segmentTimingConfidence = Number((confTotal / Math.max(1, takeRecordsDraft.length)).toFixed(2));

    // Reconstruct full scene timeline (dialogue + pause + action cues) in exact script order
    const takeByTakeId = new Map(multiTakesMeta.map((t) => [t.takeId, t]));
    const timelineEntries: SceneTimelineEntry[] = [];
    let silenceCursorIdx = 0;
    let lastKnownCursorMs = 0;
    let takeOrdForTimeline = 0;

    for (const line of rawLines) {
      const lType = line.type || 'dialogue';
      if (lType === 'pause') {
        const sOff = silenceOffsets[silenceCursorIdx];
        silenceCursorIdx += 1;
        const pauseStart = sOff ? sOff.startMs : lastKnownCursorMs;
        const pauseDur = sOff ? sOff.durationMs : Math.round((line.pauseSeconds || 1.0) * 1000);
        timelineEntries.push({
          type: 'pause',
          sceneId: resolvedSceneId,
          startMs: pauseStart,
          durationMs: pauseDur,
          startMode: 'after_previous',
        });
        lastKnownCursorMs = pauseStart + pauseDur;
      } else if (lType === 'action') {
        timelineEntries.push({
          type: 'action',
          sceneId: resolvedSceneId,
          startMs: lastKnownCursorMs,
          durationMs: 0,
          startMode: 'after_previous',
          actionText: line.actionText || '',
        });
      } else if (line.text.trim()) {
        const takeRec = multiTakesMeta[takeOrdForTimeline];
        takeOrdForTimeline += 1;
        if (takeRec) {
          const found = takeByTakeId.get(takeRec.takeId) || takeRec;
          timelineEntries.push({
            type: 'dialogue',
            sceneId: resolvedSceneId,
            takeId: found.takeId,
            takeVersion: found.takeVersion,
            speaker: found.speakerName,
            voiceProfileId: found.voiceProfileId,
            audioUrl: found.audioUrl,
            startMs: found.timelineStartMs,
            durationMs: found.durationMs,
            startMode: 'after_previous',
            wordTimings: found.wordTimings,
            status: found.status,
          });
          lastKnownCursorMs = found.timelineStartMs + found.durationMs;
        }
      }
    }

    multiTimelineManifest = {
      projectId: payload.projectId,
      sceneId: resolvedSceneId,
      mood: sceneMood,
      ambience: sceneAmbience,
      totalSceneDurationMs: sceneStitched.durationMs,
      totalDialogueDurationMs: dialogueStitched.durationMs,
      timeline: timelineEntries,
    };

    rawMasterWav = sceneStitched.wavBuffer;

    if (payload.separateStems) {
      stemsMeta = [];
      for (const [speakerName, bufs] of speakerBuckets.entries()) {
        const stemStitched = stitchWavBuffers(bufs, 180, targetSampleRate, targetChannels);
        const stemRecord = saveStoredClip({
          fileName: `${resolvedSceneId}_${sanitizeDownloadFilename(speakerName.toLowerCase())}_stem.wav`,
          wavBuffer: stemStitched.wavBuffer,
          format: 'wav',
          mimeType: 'audio/wav',
          sampleRate: targetSampleRate,
          channels: targetChannels,
          durationMs: stemStitched.durationMs,
          voiceId,
          voiceName: speakerName,
          modelUsed: actualModelUsed,
          language,
          displayText: `${speakerName} stem`,
          masteringPreset,
          timingSource: 'estimated',
          timingConfidence: 0.5,
          wordTimings: [],
          phraseTimings: [],
          speechEnvelope: stemStitched.speechEnvelope,
          waveformPeaks: stemStitched.waveformPeaks,
        });
        stemsMeta.push({
          speaker: speakerName,
          clipId: stemRecord.id,
          audioUrl: `/api/clips/${stemRecord.id}.wav`,
          durationMs: stemStitched.durationMs,
        });
      }
    }

    saveSceneRecord({
      sceneId: resolvedSceneId,
      projectId: payload.projectId,
      mood: sceneMood,
      ambience: sceneAmbience,
      language,
      sampleRate: targetSampleRate,
      channels: targetChannels,
      masteringPreset,
      speed,
      outputMode: resolvedOutputMode,
      strictVoiceConsistency: payload.strictVoiceConsistency,
      speakers: activeSpeakers,
      voiceProfiles: Array.from(voiceProfilesMap.values()),
      dialogueLines: rawLines,
      takes: multiTakesMeta,
      dialogueMasterClipId: savedDialogueMaster.id,
      sceneMasterClipId: savedSceneMaster.id,
      timelineManifest: multiTimelineManifest,
      createdAt: nowIso,
    });
  } else {
    // Single-voice synthesis
    const rawScript = (payload.text || '').trim();
    const parsedSegments = splitScriptIntoSegments(rawScript);
    const hasMultipleEmotions =
      new Set(parsedSegments.map((s) => s.emotion).filter(Boolean)).size > 1;
    const useSegmentPipeline =
      Boolean(payload.segmentMode) || (parsedSegments.length > 1 && hasMultipleEmotions);

    displayTextForCaptions = stripInlinePerformanceTags(rawScript);

    if (useSegmentPipeline && parsedSegments.length > 1) {
      const segRawWavs: Buffer[] = [];
      const segProcessedInfos: Array<{
        seg: (typeof parsedSegments)[number];
        wavBuffer: Buffer;
        durationMs: number;
      }> = [];

      for (const seg of parsedSegments) {
        const pron = applyPronunciationRules(seg.rawText, activePronunciations, language);
        pron.appliedTerms.forEach((t) => appliedPronunciations.add(t));
        const segStyle = buildStyleInstruction({
          language,
          stylePrompt: payload.stylePrompt || resolvedVoicePreset.defaultStyle,
          customVoiceDescription: payload.customVoiceDescription,
          speed,
          pitchRegister,
          emotionIntensity,
          expressiveControls: payload.expressiveControls,
          pronunciationPrompt: pron.pronunciationPrompt,
          emotionHint: seg.emotionPrompt,
        });
        const segRes = await synthesizeSingleChunkAcrossProviders({
          ai,
          preferredModel: actualModelUsed,
          modelTier,
          text: pron.ttsText,
          voiceId,
          voiceName,
          language,
          pitchRegister,
          speed,
          styleInstruction: segStyle,
          seed: payload.seed,
          useChunkCache: true,
        });
        actualModelUsed = segRes.actualModel;
        const processedSeg = processWavAudio(segRes.buffer, {
          targetSampleRate,
          targetChannels,
          trimSilence: true,
          normalize,
          masteringPreset,
        });
        segRawWavs.push(processedSeg.wavBuffer);
        segProcessedInfos.push({
          seg,
          wavBuffer: processedSeg.wavBuffer,
          durationMs: processedSeg.durationMs,
        });
      }

      const stitched = stitchWavBuffers(segRawWavs, 140, targetSampleRate, targetChannels);
      rawMasterWav = stitched.wavBuffer;
      segmentsMeta = [];
      alignedWordsFromSegments = [];
      let confSum = 0;

      for (let i = 0; i < segProcessedInfos.length; i += 1) {
        const info = segProcessedInfos[i];
        const offset = stitched.offsetsMs[i];
        const parsedSegWav = parseWavBuffer(info.wavBuffer);
        const segEnv = extractSpeechEnvelope(
          parsedSegWav.pcm,
          parsedSegWav.sampleRate,
          parsedSegWav.channels,
          25
        );
        const segAlign = alignWordsToWavPcm(
          info.seg.displayText,
          parsedSegWav.pcm,
          parsedSegWav.sampleRate,
          parsedSegWav.channels
        );
        confSum += segAlign.timingConfidence;

        const segRecord = saveStoredClip({
          wavBuffer: info.wavBuffer,
          format: 'wav',
          mimeType: 'audio/wav',
          sampleRate: targetSampleRate,
          channels: targetChannels,
          durationMs: info.durationMs,
          voiceId,
          voiceName: voiceDisplayName,
          modelUsed: actualModelUsed,
          language,
          displayText: info.seg.displayText,
          stylePrompt: payload.stylePrompt,
          speed,
          masteringPreset,
          timingSource: segAlign.timingSource,
          timingConfidence: segAlign.timingConfidence,
          wordTimings: segAlign.wordTimings,
          phraseTimings: segAlign.phraseTimings,
          speechEnvelope: segEnv,
          waveformPeaks: extractWaveformPeaks(parsedSegWav.pcm, parsedSegWav.channels, 120),
        });

        segmentsMeta.push({
          index: i,
          text: info.seg.displayText,
          emotion: info.seg.emotion,
          clipId: segRecord.id,
          audioUrl: `/api/clips/${segRecord.id}.wav`,
          durationMs: info.durationMs,
          startMs: offset.startMs,
          endMs: offset.endMs,
        });

        for (const wt of segAlign.wordTimings) {
          const absStart = offset.startMs + wt.startMs;
          const absEnd = offset.startMs + wt.endMs;
          alignedWordsFromSegments.push({
            ...wt,
            segmentIndex: i,
            emotion: info.seg.emotion,
            startMs: absStart,
            endMs: absEnd,
            startSeconds: Number((absStart / 1000).toFixed(3)),
            endSeconds: Number((absEnd / 1000).toFixed(3)),
          });
        }
      }
      segmentTimingConfidence = Number((confSum / Math.max(1, segProcessedInfos.length)).toFixed(2));
    } else {
      const pron = applyPronunciationRules(rawScript, activePronunciations, language);
      pron.appliedTerms.forEach((t) => appliedPronunciations.add(t));
      const singleEmotion = parsedSegments[0]?.emotionPrompt;
      const cleanTtsText = pron.ttsText.replace(/\[[A-Z_]{2,24}\]/g, '').replace(/\s+/g, ' ').trim();
      const baseStyleInstruction = buildStyleInstruction({
        language,
        stylePrompt: payload.stylePrompt || '',
        customVoiceDescription: payload.customVoiceDescription,
        speed,
        pitchRegister,
        emotionIntensity,
        expressiveControls: payload.expressiveControls,
        pronunciationPrompt: pron.pronunciationPrompt,
        emotionHint: singleEmotion,
      });

      const chunkPlans = splitLongScriptIntoChunkPlans(pron.ttsText || cleanTtsText, 3500);
      if (chunkPlans.length <= 1) {
        const singleText = (chunkPlans[0]?.text || cleanTtsText || pron.ttsText)
          .replace(/\[[A-Z_]{2,24}\]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const singleRes = await synthesizeSingleChunkAcrossProviders({
          ai,
          preferredModel: actualModelUsed,
          modelTier,
          text: singleText,
          voiceId,
          voiceName,
          language,
          pitchRegister,
          speed,
          styleInstruction: baseStyleInstruction,
          seed: payload.seed,
          useChunkCache: false,
        });
        rawMasterWav = singleRes.buffer;
        actualModelUsed = singleRes.actualModel;
      } else {
        // Synthesize chunks with consistent voice/style, controlled pauses, and cacheable chunk resumption
        const chunkWavs: Buffer[] = [];
        for (const plan of chunkPlans) {
          const chunkCleanText = plan.text
            .replace(/\[[A-Z_]{2,24}\]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!chunkCleanText) continue;

          const chunkStyle = plan.emotion
            ? buildStyleInstruction({
                language,
                stylePrompt: payload.stylePrompt || '',
                customVoiceDescription: payload.customVoiceDescription,
                speed,
                pitchRegister,
                emotionIntensity,
                expressiveControls: payload.expressiveControls,
                pronunciationPrompt: pron.pronunciationPrompt,
                emotionHint: getEmotionStyleHint(plan.emotion),
              })
            : baseStyleInstruction;

          const chunkRes = await synthesizeSingleChunkAcrossProviders({
            ai,
            preferredModel: actualModelUsed,
            modelTier,
            text: chunkCleanText,
            voiceId,
            voiceName,
            language,
            pitchRegister,
            speed,
            styleInstruction: chunkStyle,
            seed: payload.seed,
            useChunkCache: true,
          });
          actualModelUsed = chunkRes.actualModel;

          // Trim leading/trailing dead air on each chunk so stitched pauses stay controlled
          const cleanChunk = processWavAudio(chunkRes.buffer, {
            targetSampleRate,
            targetChannels: 1,
            trimSilence: true,
            normalize: false,
            masteringPreset: 'none',
          });
          chunkWavs.push(cleanChunk.wavBuffer);
        }

        const averageGap = Math.round(
          chunkPlans.slice(0, -1).reduce((acc, p) => acc + (p.breakAfterMs || 150), 0) /
            Math.max(1, chunkPlans.length - 1)
        );
        rawMasterWav = stitchWavBuffers(
          chunkWavs,
          Math.max(100, Math.min(260, averageGap || 150)),
          targetSampleRate,
          targetChannels
        ).wavBuffer;
      }
    }
  }

  // For multi-speaker mode, we already saved the sceneMaster & dialogueMaster clips directly;
  // avoid re-trimming/re-normalizing or losing multi-speaker pause timing!
  if (mode === 'multi' && multiSceneMasterMeta && multiDialogueMasterMeta) {
    const primaryMaster = multiSceneMasterMeta;
    const primaryRec = getClipRecord(primaryMaster.clipId)!;
    const primaryAudio = getClipAudioBuffer(primaryMaster.clipId, false)!;
    const wordTimings = alignedWordsFromSegments || [];
    const phraseTimings = alignWordsToEnvelope(
      displayTextForCaptions,
      primaryRec.durationMs,
      primaryRec.speechEnvelope
    ).phraseTimings;

    // Update saved master clip records with combined wordTimings for subtitle endpoints
    const primaryAudioPath = `/api/clips/${primaryRec.id}.${primaryRec.format}`;
    primaryRec.wordTimings = wordTimings;
    primaryRec.phraseTimings = phraseTimings;
    primaryRec.timingConfidence = segmentTimingConfidence ?? 0.85;
    primaryRec.segments = segmentsMeta;

    if (payload.projectId) {
      addClipToProject(payload.projectId, {
        clipId: primaryRec.id,
        title: `${resolvedSceneId} Master`,
        text: displayTextForCaptions,
        voiceId: 'multi-cast',
        voiceName: primaryRec.voiceName,
        language,
        durationMs: primaryRec.durationMs,
        sampleRate: primaryRec.sampleRate,
        channels: primaryRec.channels,
        audioUrl: primaryAudioPath,
        downloadUrl: `${primaryAudioPath}?download=1`,
      });
    }

    return {
      clipId: primaryRec.id,
      audioUrl: primaryMaster.audioUrl,
      downloadUrl: primaryMaster.downloadUrl,
      wordSrtUrl: `/api/clips/${primaryRec.id}/subtitles/srt?granularity=word&download=1`,
      audioBase64: primaryAudio.buffer.toString('base64'),
      mimeType: primaryAudio.mimeType,
      format: primaryRec.format,
      sampleRate: primaryRec.sampleRate,
      channels: primaryRec.channels,
      sizeBytes: primaryAudio.buffer.length,
      modelUsed: actualModelUsed,
      voiceId: 'multi-cast',
      voiceName: primaryRec.voiceName,
      voiceUsed: primaryRec.voiceName,
      durationEstimateSec: Math.max(1, Math.round(primaryRec.durationMs / 1000)),
      durationMs: primaryRec.durationMs,
      timingSource: 'forced_alignment',
      timingConfidence: segmentTimingConfidence ?? 0.85,
      ...(payload.returnWordTimings === false ? {} : { wordTimings, phraseTimings }),
      ...(payload.includeWordLevelSrt && wordTimings.length > 0
        ? { wordSrt: generateWordLevelSrt(wordTimings) }
        : {}),
      speechEnvelope: primaryRec.speechEnvelope,
      ...(payload.returnWaveformPeaks === false
        ? {}
        : { waveformPeaks: primaryRec.waveformPeaks }),
      segments: segmentsMeta,
      stems: stemsMeta,
      appliedPronunciations: Array.from(appliedPronunciations),
      projectId: payload.projectId,
      sceneId: resolvedSceneId,
      outputMode: resolvedOutputMode,
      dialogueMaster: multiDialogueMasterMeta,
      sceneMaster: multiSceneMasterMeta,
      takes: resolvedOutputMode === 'single_wav' ? undefined : multiTakesMeta,
      timelineManifest: multiTimelineManifest,
      pacingReport: multiPacingReport,
    };
  }

  // Final mastering, target duration fitting, sample rate, channels
  const processed = processWavAudio(rawMasterWav!, {
    targetSampleRate,
    targetChannels,
    trimSilence,
    normalize,
    masteringPreset,
    targetDurationSeconds: payload.targetDurationSeconds,
    durationToleranceSeconds: payload.durationToleranceSeconds,
    fitMode: payload.fitMode || 'stretch',
  });

  // Acoustic forced alignment directly against finished WAV PCM samples
  const parsedMaster = parseWavBuffer(processed.wavBuffer);
  let wordTimings: WordTiming[];
  let phraseTimings: ReturnType<typeof alignWordsToWavPcm>['phraseTimings'];
  let timingSource: TimingSource;
  let timingConfidence: number;

  if (alignedWordsFromSegments) {
    // Re-scale segment words gently if final mastering trimmed/stretched duration
    const origLastMs = alignedWordsFromSegments[alignedWordsFromSegments.length - 1]?.endMs || processed.durationMs;
    const scale = origLastMs > 0 ? processed.durationMs / origLastMs : 1;
    wordTimings =
      Math.abs(scale - 1) > 0.03
        ? alignedWordsFromSegments.map((w) => {
            const s = Math.round(w.startMs * scale);
            const e = Math.max(s + 35, Math.min(processed.durationMs, Math.round(w.endMs * scale)));
            return {
              ...w,
              startMs: s,
              endMs: e,
              startSeconds: Number((s / 1000).toFixed(3)),
              endSeconds: Number((e / 1000).toFixed(3)),
            };
          })
        : alignedWordsFromSegments;
    phraseTimings = alignWordsToEnvelope(
      displayTextForCaptions,
      processed.durationMs,
      processed.speechEnvelope
    ).phraseTimings;
    timingSource = 'forced_alignment';
    timingConfidence = segmentTimingConfidence ?? 0.84;
  } else {
    const pcmAligned = alignWordsToWavPcm(
      displayTextForCaptions,
      parsedMaster.pcm,
      processed.sampleRate,
      processed.channels
    );
    wordTimings = pcmAligned.wordTimings;
    phraseTimings = pcmAligned.phraseTimings;
    timingSource = pcmAligned.timingSource;
    timingConfidence = pcmAligned.timingConfidence;
  }

  // Optional format transcoding (mp3, m4a, flac) via ffmpeg
  const encoded = await transcodeWavToFormat(processed.wavBuffer, format, bitrateKbps);

  const saved = saveStoredClip({
    wavBuffer: processed.wavBuffer,
    encodedBuffer: encoded.actualFormat !== 'wav' ? encoded.buffer : undefined,
    format: encoded.actualFormat,
    mimeType: encoded.mimeType,
    sampleRate: processed.sampleRate,
    channels: processed.channels,
    durationMs: processed.durationMs,
    voiceId,
    voiceName: voiceDisplayName,
    modelUsed: actualModelUsed,
    language,
    displayText: displayTextForCaptions,
    stylePrompt: payload.stylePrompt,
    speed,
    masteringPreset,
    timingSource,
    timingConfidence,
    wordTimings,
    phraseTimings,
    speechEnvelope: processed.speechEnvelope,
    waveformPeaks: processed.waveformPeaks,
    segments: segmentsMeta,
  });

  if (payload.projectId) {
    addClipToProject(payload.projectId, {
      clipId: saved.id,
      title: displayTextForCaptions.slice(0, 48),
      text: displayTextForCaptions,
      voiceId,
      voiceName: voiceDisplayName,
      language,
      durationMs: saved.durationMs,
      sampleRate: saved.sampleRate,
      channels: saved.channels,
      audioUrl: `/api/clips/${saved.id}.${encoded.actualFormat}`,
      downloadUrl: `/api/clips/${saved.id}.${encoded.actualFormat}?download=1`,
    });
  }

  const audioUrl = `/api/clips/${saved.id}.${encoded.actualFormat}`;
  const downloadUrl = `/api/clips/${saved.id}.${encoded.actualFormat}?download=1`;
  const wordSrtUrl = `/api/clips/${saved.id}/subtitles/srt?granularity=word&download=1`;

  return {
    clipId: saved.id,
    audioUrl,
    downloadUrl,
    wordSrtUrl,
    audioBase64: encoded.buffer.toString('base64'),
    mimeType: encoded.mimeType,
    format: encoded.actualFormat,
    sampleRate: processed.sampleRate,
    channels: processed.channels,
    sizeBytes: encoded.buffer.length,
    modelUsed: actualModelUsed,
    voiceId,
    voiceName: voiceDisplayName,
    voiceUsed: voiceDisplayName,
    durationEstimateSec: Math.max(1, Math.round(processed.durationMs / 1000)),
    durationMs: processed.durationMs,
    timingSource,
    timingConfidence,
    ...(payload.returnWordTimings === false
      ? {}
      : { wordTimings, phraseTimings }),
    ...(payload.includeWordLevelSrt && wordTimings.length > 0
      ? { wordSrt: generateWordLevelSrt(wordTimings) }
      : {}),
    speechEnvelope: processed.speechEnvelope,
    ...(payload.returnWaveformPeaks === false
      ? {}
      : { waveformPeaks: processed.waveformPeaks }),
    segments: segmentsMeta,
    stems: stemsMeta,
    appliedPronunciations: Array.from(appliedPronunciations),
  };
}

export async function regenerateClipSegment(params: {
  clipId: string;
  segmentIndex: number;
  text?: string;
  emotion?: string;
  voiceId?: string;
  stylePrompt?: string;
  speed?: number;
}): Promise<GenerateResponsePayload> {
  const existing = getClipRecord(params.clipId);
  if (!existing || !existing.segments || !existing.segments[params.segmentIndex]) {
    throw new InputValidationError('Clip or segment index not found.');
  }

  const segments = [...existing.segments];
  const targetSeg = segments[params.segmentIndex];
  const nextText = (params.text ?? targetSeg.text).trim();
  if (!nextText) {
    throw new InputValidationError('Replacement segment text cannot be empty.');
  }
  const nextEmotion = params.emotion ?? targetSeg.emotion;

  const voicePreset =
    VOICE_PRESETS.find((v) => v.id === (params.voiceId || existing.voiceId)) ?? VOICE_PRESETS[0];

  const activePronunciations = listPronunciations();
  const pron = applyPronunciationRules(nextText, activePronunciations, existing.language);
  const styleInstruction = buildStyleInstruction({
    language: existing.language,
    stylePrompt: params.stylePrompt || voicePreset.defaultStyle,
    speed: params.speed ?? 1.0,
    pronunciationPrompt: pron.pronunciationPrompt,
    emotionHint: getEmotionStyleHint(nextEmotion),
  });

  const ai = getGeminiClientOptional();
  const segResult = await synthesizeSingleChunkAcrossProviders({
    ai,
    preferredModel: existing.modelUsed || 'gemini-3.8-flash-lite-tts',
    modelTier: existing.modelUsed?.startsWith('keyless:')
      ? 'keyless'
      : existing.modelUsed === 'gemini-3.8-flash-tts'
        ? 'expressive'
        : 'standard',
    text: pron.ttsText,
    voiceId: voicePreset.id,
    voiceName: voicePreset.baseVoice,
    language: existing.language,
    speed: params.speed ?? 1.0,
    styleInstruction,
    useChunkCache: true,
  });

  const processedNewSeg = processWavAudio(segResult.buffer, {
    targetSampleRate: existing.sampleRate,
    targetChannels: existing.channels,
    trimSilence: true,
    normalize: true,
    masteringPreset: existing.masteringPreset,
  });

  const parsedNewSeg = parseWavBuffer(processedNewSeg.wavBuffer);
  const segEnv = extractSpeechEnvelope(
    parsedNewSeg.pcm,
    existing.sampleRate,
    existing.channels,
    25
  );
  const segAlign = alignWordsToWavPcm(
    nextText,
    parsedNewSeg.pcm,
    existing.sampleRate,
    existing.channels
  );

  const savedNewSeg = saveStoredClip({
    wavBuffer: processedNewSeg.wavBuffer,
    format: 'wav',
    mimeType: 'audio/wav',
    sampleRate: existing.sampleRate,
    channels: existing.channels,
    durationMs: processedNewSeg.durationMs,
    voiceId: voicePreset.id,
    voiceName: `${voicePreset.name} (${voicePreset.roleTitle})`,
    modelUsed: segResult.actualModel,
    language: existing.language,
    displayText: nextText,
    masteringPreset: existing.masteringPreset,
    timingSource: segAlign.timingSource,
    timingConfidence: segAlign.timingConfidence,
    wordTimings: segAlign.wordTimings,
    phraseTimings: segAlign.phraseTimings,
    speechEnvelope: segEnv,
    waveformPeaks: extractWaveformPeaks(parsedNewSeg.pcm, existing.channels, 120),
  });

  segments[params.segmentIndex] = {
    index: params.segmentIndex,
    text: nextText,
    emotion: nextEmotion,
    clipId: savedNewSeg.id,
    audioUrl: `/api/clips/${savedNewSeg.id}.wav`,
    durationMs: processedNewSeg.durationMs,
    startMs: targetSeg.startMs,
    endMs: targetSeg.startMs + processedNewSeg.durationMs,
  };

  // Re-stitch all segments cleanly
  const segBuffers: Buffer[] = [];
  for (const seg of segments) {
    const segAudio = getClipAudioBuffer(seg.clipId, true);
    if (segAudio) segBuffers.push(segAudio.buffer);
  }

  const stitched = stitchWavBuffers(segBuffers, 140, existing.sampleRate, existing.channels);
  const updatedSegments: SpeechSegmentMeta[] = [];
  const combinedWords: WordTiming[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const off = stitched.offsetsMs[i];
    const segRec = getClipRecord(seg.clipId);
    updatedSegments.push({
      ...seg,
      startMs: off.startMs,
      endMs: off.endMs,
      durationMs: off.endMs - off.startMs,
    });
    if (segRec?.wordTimings) {
      for (const wt of segRec.wordTimings) {
        const absStart = off.startMs + wt.startMs;
        const absEnd = off.startMs + wt.endMs;
        combinedWords.push({
          ...wt,
          segmentIndex: i,
          emotion: seg.emotion,
          startMs: absStart,
          endMs: absEnd,
          startSeconds: Number((absStart / 1000).toFixed(3)),
          endSeconds: Number((absEnd / 1000).toFixed(3)),
        });
      }
    }
  }

  const fullDisplayText = updatedSegments.map((s) => s.text).join(' ');
  const fullPhraseTimings = alignWordsToEnvelope(
    fullDisplayText,
    stitched.durationMs,
    stitched.speechEnvelope
  ).phraseTimings;

  const savedMaster = saveStoredClip({
    wavBuffer: stitched.wavBuffer,
    format: 'wav',
    mimeType: 'audio/wav',
    sampleRate: existing.sampleRate,
    channels: existing.channels,
    durationMs: stitched.durationMs,
    voiceId: existing.voiceId,
    voiceName: existing.voiceName,
    modelUsed: segResult.actualModel,
    language: existing.language,
    displayText: fullDisplayText,
    masteringPreset: existing.masteringPreset,
    timingSource: 'forced_alignment',
    timingConfidence: segAlign.timingConfidence,
    wordTimings: combinedWords,
    phraseTimings: fullPhraseTimings,
    speechEnvelope: stitched.speechEnvelope,
    waveformPeaks: stitched.waveformPeaks,
    segments: updatedSegments,
  });

  return {
    clipId: savedMaster.id,
    audioUrl: `/api/clips/${savedMaster.id}.wav`,
    downloadUrl: `/api/clips/${savedMaster.id}.wav?download=1`,
    audioBase64: stitched.wavBuffer.toString('base64'),
    mimeType: 'audio/wav',
    format: 'wav',
    sampleRate: savedMaster.sampleRate,
    channels: savedMaster.channels,
    sizeBytes: stitched.wavBuffer.length,
    modelUsed: savedMaster.modelUsed,
    voiceId: savedMaster.voiceId,
    voiceName: savedMaster.voiceName,
    voiceUsed: savedMaster.voiceName,
    durationEstimateSec: Math.max(1, Math.round(stitched.durationMs / 1000)),
    durationMs: stitched.durationMs,
    timingSource: 'forced_alignment',
    timingConfidence: segAlign.timingConfidence,
    wordTimings: combinedWords,
    phraseTimings: fullPhraseTimings,
    speechEnvelope: stitched.speechEnvelope,
    waveformPeaks: stitched.waveformPeaks,
    segments: updatedSegments,
  };
}

export async function translateSpeechScript(
  text: string,
  targetLanguage: 'en' | 'hi' | 'bilingual',
  preserveDuration = false
): Promise<string> {
  if (!text || !text.trim()) {
    throw new InputValidationError('Enter text to translate or adapt.');
  }

  const ai = getGeminiClientOptional();

  if (ai) {
    const targetDesc =
      targetLanguage === 'hi'
        ? 'natural, spoken Hindi in Devanagari script (हिन्दी)'
        : targetLanguage === 'bilingual'
          ? 'natural urban Hinglish (blending Hindi in Devanagari with conversational English phrases where natural)'
          : 'natural, expressive English';

    const durationRule = preserveDuration
      ? ' Match the approximate spoken syllable count and sentence pacing of the source so the localized voiceover fits the same video duration.'
      : '';

    try {
      const response = await generateTextWithFallback({
        ai,
        primaryModel: 'gemini-4-hydrogen',
        fallbackModel: 'gemini-2.5-flash',
        contents: `Translate or adapt the following voiceover script into ${targetDesc}.${durationRule} Preserve any inline vocal tags like <breath>, <laugh>, <chuckle>, <sigh>, <gasp>, |yeah|, |mhm|, or [CURIOUS]/[AWE] exactly as written. Return ONLY the adapted script text with no commentary or quotes.\n\nScript:\n${text.trim()}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });

      const translatedText = (response.text ?? '').trim();
      if (translatedText) {
        return translatedText;
      }
    } catch (err) {
      if (!isQuotaOrRateError(err)) {
        throw err;
      }
      // Fall through to keyless translation when Gemini text quota is exhausted
    }
  }

  return await translateScriptKeyless(text, targetLanguage);
}

export async function localizeNarration(params: {
  text: string;
  targetLanguages: LanguageMode[];
  voiceId?: string;
  preserveDuration?: boolean;
  targetDurationSeconds?: number;
  sampleRate?: SampleRateHz;
  channels?: ChannelCount;
  masteringPreset?: MasteringPreset;
}): Promise<
  Array<{
    language: LanguageMode;
    script: string;
    result: GenerateResponsePayload;
    srt: string;
  }>
> {
  if (!params.text?.trim()) {
    throw new InputValidationError('Script text is required for localization.');
  }
  const srcStats = countWordsAndChars(params.text);
  const targetSec =
    params.targetDurationSeconds ||
    (params.preserveDuration ? Math.max(2, srcStats.estimatedSeconds) : undefined);

  const outputs: Array<{
    language: LanguageMode;
    script: string;
    result: GenerateResponsePayload;
    srt: string;
  }> = [];

  for (const lang of params.targetLanguages) {
    const localizedText = await translateSpeechScript(params.text, lang, Boolean(params.preserveDuration));
    const defaultVoice = lang === 'hi' ? 'aarav' : lang === 'bilingual' ? 'vikram' : 'ethan';
    const vPreset = VOICE_PRESETS.find((v) => v.id === (params.voiceId || defaultVoice)) ?? VOICE_PRESETS[0];

    const res = await synthesizeSpeech({
      mode: 'single',
      language: lang,
      modelTier: 'standard',
      text: localizedText,
      voiceId: vPreset.id,
      voiceName: vPreset.baseVoice,
      stylePrompt: vPreset.defaultStyle,
      speed: 1.0,
      sampleRate: params.sampleRate || 48000,
      channels: params.channels || 1,
      masteringPreset: params.masteringPreset || 'instagram_reel',
      targetDurationSeconds: targetSec,
      fitMode: params.preserveDuration ? 'stretch' : 'natural',
    });

    const srt = generateSubtitles({
      wordTimings: res.wordTimings || [],
      format: 'srt',
      preset: 'rainbow_reels',
    });

    outputs.push({
      language: lang,
      script: localizedText,
      result: res,
      srt,
    });
  }

  return outputs;
}

export async function resolveInputAudioBuffer(input: {
  clipId?: string;
  audioUrl?: string;
  audioBase64?: string;
  audioFile?: { download_url?: string; url?: string; mime_type?: string };
}): Promise<{ buffer: Buffer; mimeType: string; sourceText?: string }> {
  if (input.clipId) {
    const found = getClipAudioBuffer(input.clipId, true);
    if (!found) {
      throw new InputValidationError(`Audio clip '${input.clipId}' was not found.`);
    }
    return {
      buffer: found.buffer,
      mimeType: found.mimeType,
      sourceText: found.record.displayText,
    };
  }
  if (input.audioBase64) {
    const clean = input.audioBase64.replace(/^data:[^;]+;base64,/, '');
    return {
      buffer: Buffer.from(clean, 'base64'),
      mimeType: input.audioFile?.mime_type || 'audio/wav',
    };
  }
  const url = input.audioFile?.download_url || input.audioFile?.url || input.audioUrl;
  if (url) {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch input audio from URL (${res.status}).`);
    }
    const arrayBuf = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      mimeType: res.headers.get('content-type') || input.audioFile?.mime_type || 'audio/wav',
    };
  }
  throw new InputValidationError('Provide clipId, audioBase64, audioUrl, or an attached audioFile.');
}

export async function transcribeAudioBuffer(buffer: Buffer, mimeType = 'audio/wav'): Promise<string> {
  const ai = getGeminiClient();
  const response = await generateTextWithFallback({
    ai,
    primaryModel: 'gemini-3.5-transcribe',
    fallbackModel: 'gemini-2.5-flash',
    contents: {
      parts: [
        {
          inlineData: {
            mimeType,
            data: buffer.toString('base64'),
          },
        },
        { text: 'Transcribe this audio accurately, preserving English and Hindi (Devanagari) words naturally.' },
      ],
    },
  });
  return (response.text ?? '').trim();
}

export async function analyzeVoiceBuffer(
  buffer: Buffer,
  mimeType = 'audio/wav'
): Promise<{
  transcript: string;
  voiceDescription: string;
  recommendedVoiceId: string;
  recommendedStylePrompt: string;
  estimatedWpm: number;
  durationMs: number;
}> {
  const ai = getGeminiClient();
  const parsed = parseWavBuffer(buffer);
  const response = await generateTextWithFallback({
    ai,
    primaryModel: 'gemini-4-hydrogen',
    fallbackModel: 'gemini-2.5-flash',
    contents: {
      parts: [
        { inlineData: { mimeType, data: buffer.toString('base64') } },
        {
          text: `Analyze this speaker's voice characteristics (pitch register, cadence, warmth, accent, energy, and style) and also transcribe what is said. Return JSON with keys: transcript, voiceDescription, recommendedStylePrompt, estimatedWpm, recommendedPresetId (choose best match from: ${VOICE_PRESETS.map((v) => v.id).join(', ')}).`,
        },
      ],
    },
    config: {
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });

  const fallback = {
    transcript: '',
    voiceDescription: 'Warm, articulate studio narrator',
    recommendedStylePrompt: 'Measured, engaging studio narration',
    estimatedWpm: 145,
    recommendedPresetId: 'ethan',
  };

  try {
    const parsedJson = JSON.parse((response.text ?? '{}').trim());
    return {
      transcript: parsedJson.transcript || fallback.transcript,
      voiceDescription: parsedJson.voiceDescription || fallback.voiceDescription,
      recommendedVoiceId:
        VOICE_PRESETS.find((v) => v.id === parsedJson.recommendedPresetId)?.id || 'ethan',
      recommendedStylePrompt: parsedJson.recommendedStylePrompt || fallback.recommendedStylePrompt,
      estimatedWpm: Number(parsedJson.estimatedWpm) || fallback.estimatedWpm,
      durationMs: parsed.durationMs,
    };
  } catch {
    return {
      transcript: fallback.transcript,
      voiceDescription: fallback.voiceDescription,
      recommendedVoiceId: 'ethan',
      recommendedStylePrompt: fallback.recommendedStylePrompt,
      estimatedWpm: 145,
      durationMs: parsed.durationMs,
    };
  }
}

export async function matchAudioDuration(params: {
  buffer: Buffer;
  targetDurationSeconds: number;
  sampleRate?: SampleRateHz;
  channels?: ChannelCount;
  masteringPreset?: MasteringPreset;
  sourceText?: string;
}): Promise<GenerateResponsePayload> {
  const rate = params.sampleRate || 48000;
  const ch = params.channels === 2 ? 2 : 1;
  const processed = processWavAudio(params.buffer, {
    targetSampleRate: rate,
    targetChannels: ch,
    trimSilence: true,
    normalize: true,
    masteringPreset: params.masteringPreset || 'none',
    targetDurationSeconds: params.targetDurationSeconds,
    durationToleranceSeconds: 0.1,
    fitMode: 'stretch',
  });

  const displayText = params.sourceText || '';
  const parsedMaster = parseWavBuffer(processed.wavBuffer);
  const aligned = alignWordsToWavPcm(displayText, parsedMaster.pcm, rate, ch);
  const saved = saveStoredClip({
    wavBuffer: processed.wavBuffer,
    format: 'wav',
    mimeType: 'audio/wav',
    sampleRate: rate,
    channels: ch,
    durationMs: processed.durationMs,
    voiceId: 'matched',
    voiceName: 'Time-Matched Audio',
    modelUsed: 'svara-wsola-dsp',
    language: 'bilingual',
    displayText,
    masteringPreset: params.masteringPreset || 'none',
    timingSource: aligned.timingSource,
    timingConfidence: aligned.timingConfidence,
    wordTimings: aligned.wordTimings,
    phraseTimings: aligned.phraseTimings,
    speechEnvelope: processed.speechEnvelope,
    waveformPeaks: processed.waveformPeaks,
  });

  return {
    clipId: saved.id,
    audioUrl: `/api/clips/${saved.id}.wav`,
    downloadUrl: `/api/clips/${saved.id}.wav?download=1`,
    audioBase64: processed.wavBuffer.toString('base64'),
    mimeType: 'audio/wav',
    format: 'wav',
    sampleRate: rate,
    channels: ch,
    sizeBytes: processed.wavBuffer.length,
    modelUsed: 'svara-wsola-dsp',
    voiceId: 'matched',
    voiceName: 'Time-Matched Audio',
    voiceUsed: 'Time-Matched Audio',
    durationEstimateSec: Math.max(1, Math.round(processed.durationMs / 1000)),
    durationMs: processed.durationMs,
    timingSource: aligned.timingSource,
    timingConfidence: aligned.timingConfidence,
    wordTimings: aligned.wordTimings,
    phraseTimings: aligned.phraseTimings,
    speechEnvelope: processed.speechEnvelope,
    waveformPeaks: processed.waveformPeaks,
  };
}

export async function replaceAudioSegmentFromBuffer(params: {
  buffer: Buffer;
  startMs: number;
  endMs: number;
  replacementText: string;
  voiceId?: string;
  language?: LanguageMode;
  sampleRate?: SampleRateHz;
  channels?: ChannelCount;
}): Promise<GenerateResponsePayload> {
  if (!params.replacementText?.trim()) {
    throw new InputValidationError('Replacement text cannot be empty.');
  }
  const rate = params.sampleRate || 48000;
  const ch = params.channels === 2 ? 2 : 1;
  const parsedOrig = parseWavBuffer(params.buffer);
  let origMono = toMonoPcm(parsedOrig.pcm, parsedOrig.channels);
  if (parsedOrig.sampleRate !== rate) {
    origMono = resampleMonoPcm(origMono, parsedOrig.sampleRate, rate);
  }

  const startSample = Math.max(0, Math.min(origMono.length, Math.round((params.startMs / 1000) * rate)));
  const endSample = Math.max(startSample, Math.min(origMono.length, Math.round((params.endMs / 1000) * rate)));
  const targetSpanSec = Math.max(0.4, (endSample - startSample) / rate);

  const preset = VOICE_PRESETS.find((v) => v.id === (params.voiceId || 'ethan')) ?? VOICE_PRESETS[0];
  const repRes = await synthesizeSpeech({
    mode: 'single',
    language: params.language || 'en',
    modelTier: 'standard',
    text: params.replacementText,
    voiceId: preset.id,
    voiceName: preset.baseVoice,
    stylePrompt: preset.defaultStyle,
    speed: 1.0,
    sampleRate: rate,
    channels: 1,
    targetDurationSeconds: targetSpanSec,
    fitMode: 'stretch',
  });

  const repParsed = parseWavBuffer(Buffer.from(repRes.audioBase64, 'base64'));
  const repMono = toMonoPcm(repParsed.pcm, repParsed.channels);

  const head = origMono.slice(0, startSample);
  const tail = origMono.slice(endSample);
  const combined = new Int16Array(head.length + repMono.length + tail.length);
  combined.set(head, 0);
  combined.set(repMono, head.length);
  combined.set(tail, head.length + repMono.length);

  const finalWav = encodeWavBuffer(toChannelCount(combined, ch), rate, ch);
  const durationMs = Math.round((combined.length / rate) * 1000);
  const speechEnvelope = extractSpeechEnvelope(combined, rate, 1, 25);
  const waveformPeaks = extractWaveformPeaks(combined, 1, 120);
  const aligned = alignWordsToWavPcm(params.replacementText, combined, rate, 1);

  const saved = saveStoredClip({
    wavBuffer: finalWav,
    format: 'wav',
    mimeType: 'audio/wav',
    sampleRate: rate,
    channels: ch,
    durationMs,
    voiceId: preset.id,
    voiceName: `${preset.name} (${preset.roleTitle})`,
    modelUsed: repRes.modelUsed,
    language: params.language || 'en',
    displayText: params.replacementText,
    masteringPreset: 'none',
    timingSource: aligned.timingSource,
    timingConfidence: aligned.timingConfidence,
    wordTimings: aligned.wordTimings,
    phraseTimings: aligned.phraseTimings,
    speechEnvelope,
    waveformPeaks,
  });

  return {
    clipId: saved.id,
    audioUrl: `/api/clips/${saved.id}.wav`,
    downloadUrl: `/api/clips/${saved.id}.wav?download=1`,
    audioBase64: finalWav.toString('base64'),
    mimeType: 'audio/wav',
    format: 'wav',
    sampleRate: rate,
    channels: ch,
    sizeBytes: finalWav.length,
    modelUsed: repRes.modelUsed,
    voiceId: preset.id,
    voiceName: `${preset.name} (${preset.roleTitle})`,
    voiceUsed: `${preset.name} (${preset.roleTitle})`,
    durationEstimateSec: Math.max(1, Math.round(durationMs / 1000)),
    durationMs,
    timingSource: aligned.timingSource,
    timingConfidence: aligned.timingConfidence,
    wordTimings: aligned.wordTimings,
    phraseTimings: aligned.phraseTimings,
    speechEnvelope,
    waveformPeaks,
  };
}

/**
 * Nondestructive single-take regeneration for multi-speaker scenes.
 * Preserves all sibling take identities/versions, records previous version on the regenerated take,
 * recalculates downstream startMs across the scene timeline, and optionally rebuilds both masters.
 */
export async function regenerateTake(params: {
  sceneId?: string;
  clipId?: string;
  takeId: string;
  text?: string;
  direction?: string;
  voiceId?: string;
  speed?: number;
  rebuildMaster?: boolean;
}): Promise<GenerateResponsePayload> {
  const lookupKey = params.sceneId?.trim() || params.clipId?.trim();
  if (!lookupKey) {
    throw new InputValidationError('Provide sceneId or clipId to locate the multi-speaker scene.');
  }
  const scene = getSceneRecord(lookupKey);
  if (!scene) {
    throw new InputValidationError(`Scene '${lookupKey}' not found.`);
  }

  const targetIdx = scene.takes.findIndex((t) => t.takeId === params.takeId);
  if (targetIdx < 0) {
    throw new InputValidationError(
      `Take '${params.takeId}' not found in scene '${scene.sceneId}'.`
    );
  }

  const oldTake = scene.takes[targetIdx];
  const nextText = (params.text ?? oldTake.text).trim();
  if (!nextText) {
    throw new InputValidationError('Replacement take text cannot be empty.');
  }
  const nextDirection = params.direction ?? oldTake.direction;
  const profile = scene.voiceProfiles.find((vp) => vp.id === oldTake.voiceProfileId);
  const voicePreset =
    VOICE_PRESETS.find((v) => v.id === (params.voiceId || oldTake.voiceId)) ?? VOICE_PRESETS[0];

  const activePronunciations = listPronunciations();
  const cleanDisplayText = stripInlinePerformanceTags(nextText);
  const pron = applyPronunciationRules(nextText, activePronunciations, scene.language);
  const effectiveSpeed = clampSpeed(params.speed ?? profile?.speed ?? scene.speed);
  const styleInstruction = buildStyleInstruction({
    language: scene.language,
    stylePrompt: profile?.defaultStyle || voicePreset.defaultStyle,
    speed: effectiveSpeed,
    pitchRegister: profile?.pitchRegister || 'balanced',
    pronunciationPrompt: pron.pronunciationPrompt,
    emotionHint: nextDirection,
  });

  const ai = getGeminiClientOptional();
  const preferredModel = oldTake.modelUsed || 'gemini-3.8-flash-lite-tts';
  const takeTier: EngineTier = preferredModel.startsWith('keyless:') ? 'keyless' : 'standard';

  const synthRes = await synthesizeSingleChunkAcrossProviders({
    ai,
    preferredModel,
    modelTier: takeTier,
    text: pron.ttsText,
    voiceId: voicePreset.id,
    voiceName: voicePreset.baseVoice,
    language: scene.language,
    pitchRegister: profile?.pitchRegister || 'balanced',
    speed: effectiveSpeed,
    styleInstruction,
    seed: profile?.seed,
    useChunkCache: false,
  });

  const processed = processWavAudio(synthRes.buffer, {
    targetSampleRate: scene.sampleRate,
    targetChannels: scene.channels,
    trimSilence: true,
    normalize: true,
    masteringPreset: scene.masteringPreset,
  });

  const parsedTakeWav = parseWavBuffer(processed.wavBuffer);
  const align = alignWordsToWavPcm(
    cleanDisplayText,
    parsedTakeWav.pcm,
    scene.sampleRate,
    scene.channels
  );

  const nextVersion = oldTake.takeVersion + 1;
  const versionedFileName = `${oldTake.takeId}_v${nextVersion}.wav`;
  const savedTakeClip = saveStoredClip({
    fileName: versionedFileName,
    wavBuffer: processed.wavBuffer,
    format: 'wav',
    mimeType: 'audio/wav',
    sampleRate: scene.sampleRate,
    channels: scene.channels,
    durationMs: processed.durationMs,
    voiceId: voicePreset.id,
    voiceName: `${oldTake.speakerName} (${voicePreset.baseVoice})`,
    modelUsed: synthRes.actualModel,
    language: scene.language,
    displayText: cleanDisplayText,
    stylePrompt: styleInstruction,
    speed: effectiveSpeed,
    masteringPreset: scene.masteringPreset,
    timingSource: align.timingSource,
    timingConfidence: align.timingConfidence,
    wordTimings: align.wordTimings,
    phraseTimings: align.phraseTimings,
    speechEnvelope: processed.speechEnvelope,
    waveformPeaks: processed.waveformPeaks,
  });

  const expectedFamily = getProviderFamily(oldTake.modelUsed);
  const actualFamily = getProviderFamily(synthRes.actualModel);
  const driftWarning =
    expectedFamily !== actualFamily && !params.voiceId
      ? `Re-take used ${actualFamily} instead of prior ${expectedFamily}.`
      : undefined;

  const previousVersions = [
    ...(oldTake.previousVersions ?? []),
    {
      version: oldTake.takeVersion,
      clipId: oldTake.clipId,
      audioUrl: oldTake.audioUrl,
      downloadUrl: oldTake.downloadUrl,
      durationMs: oldTake.durationMs,
      modelUsed: oldTake.modelUsed,
      text: oldTake.text,
      direction: oldTake.direction,
      createdAt: new Date().toISOString(),
    },
  ];

  const takeAudioUrl = `/api/clips/${savedTakeClip.id}.wav?filename=${encodeURIComponent(versionedFileName)}`;
  const takeDownloadUrl = `/api/clips/${savedTakeClip.id}.wav?download=1&filename=${encodeURIComponent(versionedFileName)}`;

  const updatedTakes = scene.takes.map((t, idx) =>
    idx === targetIdx
      ? {
          ...t,
          takeVersion: nextVersion,
          previousVersions,
          fileName: versionedFileName,
          voiceId: voicePreset.id,
          modelUsed: synthRes.actualModel,
          direction: nextDirection,
          text: cleanDisplayText,
          clipId: savedTakeClip.id,
          audioUrl: takeAudioUrl,
          downloadUrl: takeDownloadUrl,
          durationMs: processed.durationMs,
          timingSource: align.timingSource,
          timingConfidence: align.timingConfidence,
          wordTimings: align.wordTimings,
          status: (driftWarning ? 'needs_review' : 'complete') as TakeStatus,
          consistencyWarning: driftWarning,
        }
      : t
  );

  // Update matching line text/direction in scene.dialogueLines nondestructively
  const updatedDialogueLines = scene.dialogueLines.map((l) =>
    l.takeId === params.takeId ||
    ((l.type || 'dialogue') === 'dialogue' && l.text === oldTake.text && updatedTakes[targetIdx].takeId === params.takeId)
      ? { ...l, text: nextText, direction: nextDirection }
      : l
  );

  // Re-stitch masters preserving sibling takes + PAUSE silences
  const shouldRebuild = params.rebuildMaster !== false;
  const takeByTakeId = new Map(updatedTakes.map((t) => [t.takeId, t]));
  const takeByOrdinal = [...updatedTakes];
  const dialogueBuffers: Buffer[] = [];
  const sceneItems: SceneTimelineStitchItem[] = [];
  let ord = 0;

  for (const line of updatedDialogueLines) {
    const lType = line.type || 'dialogue';
    if (lType === 'pause') {
      sceneItems.push({
        type: 'silence',
        durationMs: Math.round((line.pauseSeconds || 1.0) * 1000),
      });
      continue;
    }
    if (lType === 'action' || !line.text.trim()) continue;

    const takeRec = (line.takeId && takeByTakeId.get(line.takeId)) || takeByOrdinal[ord];
    ord += 1;
    if (!takeRec) continue;
    const clipBuf = getClipAudioBuffer(takeRec.clipId, true);
    if (!clipBuf) continue;
    dialogueBuffers.push(clipBuf.buffer);
    sceneItems.push({ type: 'audio', wavBuffer: clipBuf.buffer, takeId: takeRec.takeId });
  }

  let dialogueMasterMeta = scene.dialogueMasterClipId
    ? (() => {
        const rec = getClipRecord(scene.dialogueMasterClipId!);
        return rec
          ? {
              clipId: rec.id,
              audioUrl: `/api/clips/${rec.id}.${rec.format}`,
              downloadUrl: `/api/clips/${rec.id}.${rec.format}?download=1`,
              durationMs: rec.durationMs,
            }
          : undefined;
      })()
    : undefined;
  let sceneMasterMeta = scene.sceneMasterClipId
    ? (() => {
        const rec = getClipRecord(scene.sceneMasterClipId!);
        return rec
          ? {
              clipId: rec.id,
              audioUrl: `/api/clips/${rec.id}.${rec.format}`,
              downloadUrl: `/api/clips/${rec.id}.${rec.format}?download=1`,
              durationMs: rec.durationMs,
            }
          : undefined;
      })()
    : undefined;

  let finalMasterWavBuffer = processed.wavBuffer;
  let finalMasterRecord = savedTakeClip;
  let finalWordTimings: WordTiming[] = align.wordTimings;
  let finalSegments: SpeechSegmentMeta[] | undefined;

  if (shouldRebuild && sceneItems.length > 0) {
    const dStitched = stitchWavBuffers(dialogueBuffers, 135, scene.sampleRate, scene.channels);
    const sStitched = stitchSceneTimelineWav(sceneItems, scene.sampleRate, scene.channels, 130);

    const savedDMaster = saveStoredClip({
      fileName: `${scene.sceneId}_dialogue_master.wav`,
      wavBuffer: dStitched.wavBuffer,
      format: 'wav',
      mimeType: 'audio/wav',
      sampleRate: scene.sampleRate,
      channels: scene.channels,
      durationMs: dStitched.durationMs,
      voiceId: 'multi-cast',
      voiceName: `Dialogue Master (${scene.speakers.map((s) => s.name).join(', ')})`,
      modelUsed: synthRes.actualModel,
      language: scene.language,
      displayText: updatedTakes.map((t) => `${t.speakerName}: ${t.text}`).join(' '),
      masteringPreset: scene.masteringPreset,
      timingSource: 'forced_alignment',
      timingConfidence: 0.85,
      wordTimings: [],
      phraseTimings: [],
      speechEnvelope: dStitched.speechEnvelope,
      waveformPeaks: dStitched.waveformPeaks,
    });

    const savedSMaster = saveStoredClip({
      fileName: `${scene.sceneId}_scene_master.wav`,
      wavBuffer: sStitched.wavBuffer,
      format: 'wav',
      mimeType: 'audio/wav',
      sampleRate: scene.sampleRate,
      channels: scene.channels,
      durationMs: sStitched.durationMs,
      voiceId: 'multi-cast',
      voiceName: `Scene Master (${scene.sceneId})`,
      modelUsed: synthRes.actualModel,
      language: scene.language,
      displayText: updatedTakes.map((t) => `${t.speakerName}: ${t.text}`).join(' '),
      masteringPreset: scene.masteringPreset,
      timingSource: 'forced_alignment',
      timingConfidence: 0.85,
      wordTimings: [],
      phraseTimings: [],
      speechEnvelope: sStitched.speechEnvelope,
      waveformPeaks: sStitched.waveformPeaks,
    });

    const audioOffMap = new Map<string, { startMs: number; durationMs: number }>();
    const silenceOffsets = sStitched.offsets.filter((o) => o.type === 'silence');
    for (const off of sStitched.offsets) {
      if (off.type === 'audio' && off.takeId) {
        audioOffMap.set(off.takeId, { startMs: off.startMs, durationMs: off.durationMs });
      }
    }

    finalWordTimings = [];
    finalSegments = [];
    for (let i = 0; i < updatedTakes.length; i += 1) {
      const tk = updatedTakes[i];
      const off = audioOffMap.get(tk.takeId);
      if (off) {
        tk.timelineStartMs = off.startMs;
        tk.durationMs = off.durationMs;
      }
      finalSegments.push({
        index: i,
        text: `${tk.speakerName}: ${tk.text}`,
        emotion: tk.direction,
        clipId: tk.clipId,
        audioUrl: tk.audioUrl,
        durationMs: tk.durationMs,
        startMs: tk.timelineStartMs,
        endMs: tk.timelineStartMs + tk.durationMs,
      });
      for (const wt of tk.wordTimings) {
        const s = tk.timelineStartMs + wt.startMs;
        const e = tk.timelineStartMs + wt.endMs;
        finalWordTimings.push({
          ...wt,
          segmentIndex: i,
          emotion: tk.direction,
          startMs: s,
          endMs: e,
          startSeconds: Number((s / 1000).toFixed(3)),
          endSeconds: Number((e / 1000).toFixed(3)),
        });
      }
    }

    savedSMaster.wordTimings = finalWordTimings;
    savedSMaster.segments = finalSegments;

    dialogueMasterMeta = {
      clipId: savedDMaster.id,
      audioUrl: `/api/clips/${savedDMaster.id}.wav?filename=${encodeURIComponent(`${scene.sceneId}_dialogue_master.wav`)}`,
      downloadUrl: `/api/clips/${savedDMaster.id}.wav?download=1&filename=${encodeURIComponent(`${scene.sceneId}_dialogue_master.wav`)}`,
      durationMs: dStitched.durationMs,
    };
    sceneMasterMeta = {
      clipId: savedSMaster.id,
      audioUrl: `/api/clips/${savedSMaster.id}.wav?filename=${encodeURIComponent(`${scene.sceneId}_scene_master.wav`)}`,
      downloadUrl: `/api/clips/${savedSMaster.id}.wav?download=1&filename=${encodeURIComponent(`${scene.sceneId}_scene_master.wav`)}`,
      durationMs: sStitched.durationMs,
    };

    finalMasterWavBuffer = sStitched.wavBuffer;
    finalMasterRecord = savedSMaster;

    // Update timeline manifest
    const newTimeline: SceneTimelineEntry[] = [];
    let sIdx = 0;
    let cursorMs = 0;
    let dOrd = 0;
    for (const line of updatedDialogueLines) {
      const lType = line.type || 'dialogue';
      if (lType === 'pause') {
        const sOff = silenceOffsets[sIdx];
        sIdx += 1;
        const st = sOff ? sOff.startMs : cursorMs;
        const dur = sOff ? sOff.durationMs : Math.round((line.pauseSeconds || 1.0) * 1000);
        newTimeline.push({
          type: 'pause',
          sceneId: scene.sceneId,
          startMs: st,
          durationMs: dur,
          startMode: 'after_previous',
        });
        cursorMs = st + dur;
      } else if (lType === 'action') {
        newTimeline.push({
          type: 'action',
          sceneId: scene.sceneId,
          startMs: cursorMs,
          durationMs: 0,
          startMode: 'after_previous',
          actionText: line.actionText || '',
        });
      } else if (line.text.trim()) {
        const tk = updatedTakes[dOrd];
        dOrd += 1;
        if (tk) {
          newTimeline.push({
            type: 'dialogue',
            sceneId: scene.sceneId,
            takeId: tk.takeId,
            takeVersion: tk.takeVersion,
            speaker: tk.speakerName,
            voiceProfileId: tk.voiceProfileId,
            audioUrl: tk.audioUrl,
            startMs: tk.timelineStartMs,
            durationMs: tk.durationMs,
            startMode: 'after_previous',
            wordTimings: tk.wordTimings,
            status: tk.status,
          });
          cursorMs = tk.timelineStartMs + tk.durationMs;
        }
      }
    }

    scene.timelineManifest = {
      ...scene.timelineManifest,
      totalSceneDurationMs: sStitched.durationMs,
      totalDialogueDurationMs: dStitched.durationMs,
      timeline: newTimeline,
    };
  }

  saveSceneRecord({
    ...scene,
    dialogueLines: updatedDialogueLines,
    takes: updatedTakes,
    dialogueMasterClipId: dialogueMasterMeta?.clipId ?? scene.dialogueMasterClipId,
    sceneMasterClipId: sceneMasterMeta?.clipId ?? scene.sceneMasterClipId,
  });

  const primaryUrl = sceneMasterMeta?.audioUrl || takeAudioUrl;
  const primaryDownload = sceneMasterMeta?.downloadUrl || takeDownloadUrl;

  return {
    clipId: finalMasterRecord.id,
    audioUrl: primaryUrl,
    downloadUrl: primaryDownload,
    wordSrtUrl: `/api/clips/${finalMasterRecord.id}/subtitles/srt?granularity=word&download=1`,
    audioBase64: finalMasterWavBuffer.toString('base64'),
    mimeType: 'audio/wav',
    format: 'wav',
    sampleRate: finalMasterRecord.sampleRate,
    channels: finalMasterRecord.channels,
    sizeBytes: finalMasterWavBuffer.length,
    modelUsed: finalMasterRecord.modelUsed,
    voiceId: finalMasterRecord.voiceId,
    voiceName: finalMasterRecord.voiceName,
    voiceUsed: finalMasterRecord.voiceName,
    durationEstimateSec: Math.max(1, Math.round(finalMasterRecord.durationMs / 1000)),
    durationMs: finalMasterRecord.durationMs,
    timingSource: 'forced_alignment',
    timingConfidence: finalMasterRecord.timingConfidence ?? 0.85,
    wordTimings: finalWordTimings,
    speechEnvelope: finalMasterRecord.speechEnvelope,
    waveformPeaks: finalMasterRecord.waveformPeaks,
    segments: finalSegments,
    sceneId: scene.sceneId,
    projectId: scene.projectId,
    outputMode: scene.outputMode,
    dialogueMaster: dialogueMasterMeta,
    sceneMaster: sceneMasterMeta,
    takes: updatedTakes,
    timelineManifest: scene.timelineManifest,
    pacingReport: analyzeDialoguePacing(updatedDialogueLines, scene.speakers),
  };
}
