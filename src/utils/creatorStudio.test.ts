import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPronunciationRules,
  getEmotionStyleHint,
  splitScriptIntoSegments,
  stripInlinePerformanceTags,
} from './pronunciationAndEmotion';
import {
  alignWordsToEnvelope,
  alignWordsToWavPcm,
  generateSubtitles,
  generateWordLevelSrt,
  generate_subtitles,
} from './subtitleGenerator';
import { buildAiPluginManifest, buildOpenApiSpec } from '../server/openApiSpec';
import {
  applyMasteringPresetMono,
  encodeWavBuffer,
  extractSpeechEnvelope,
  extractWaveformPeaks,
  normalizeMonoPcm,
  parseWavBuffer,
  processWavAudio,
  resampleMonoPcm,
  stitchSceneTimelineWav,
  stitchWavBuffers,
  timeStretchMonoPcm,
  trimSilenceMono,
} from '../server/wavAudio';
import {
  selectTtsModel,
  splitLongScriptIntoChunkPlans,
  splitLongScriptIntoChunks,
  validateGeneratePayload,
} from './speechLogic';
import {
  analyzeDialoguePacing,
  parseScreenplayScript,
} from './screenplayParser';
import {
  checkFfmpegAvailable,
  resolveFfmpegBinary,
} from '../server/ffmpegBinary';
import {
  getOrderedGeminiPool,
  isInvalidApiKeyError,
  parseGeminiApiKeys,
} from '../server/geminiKeyPool';
import {
  InputValidationError,
  QuotaExhaustedError,
  clearModelCooldowns,
  extractRetryAfterSeconds,
  isModelOnCooldown,
  isQuotaOrRateError,
  mapApiError,
  markModelCooldown,
} from '../server/quotaError';
import { generate, normalizeWordTimings } from './generateClient';
import {
  escapeXmlForSsml,
  resolveEdgeVoiceProfile,
  resolveKeylessVoiceProfile,
  splitTextForKeylessChunks,
  stripTagsForKeylessTts,
} from '../server/keylessTts';
import {
  buildClonePresetFromMetrics,
  extractAcousticProfileFromPcm,
} from '../server/voiceAnalysis';
import {
  buildWebSpeechScript,
  computeWebSpeechPitch,
  stripTagsForWebSpeech,
  synthesizeWithWebSpeech,
} from './webSpeechFallback';
import { deriveHeaderConnectionMode } from '../components/ConnectionStatusBadge';
import type { GenerateRequestPayload, PronunciationEntry, ProviderHealthSnapshot } from '../types';

function makeSineWav(sampleRate: number, durationSec: number, freqHz = 220, amp = 8000): Buffer {
  const totalSamples = Math.round(sampleRate * durationSec);
  const pcm = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    pcm[i] = Math.round(amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return encodeWavBuffer(pcm, sampleRate, 1);
}

test('applyPronunciationRules substitutes English and Hindi terms while keeping caption text clean', () => {
  const rules: PronunciationEntry[] = [
    {
      id: 'r1',
      term: 'Leidenfrost',
      phonetic: 'LY-den-frost',
      ipa: 'ˈlaɪdənfrɒst',
      language: 'en',
      enabled: true,
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'r2',
      term: 'विद्युत',
      phonetic: 'विद्-युत',
      language: 'hi',
      enabled: true,
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'r3',
      term: 'ionosphere',
      phonetic: 'eye-ON-uh-sfeer',
      language: 'en',
      enabled: false,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];

  const displayScript = 'The Leidenfrost effect happens near the ionosphere, और विद्युत चमकती है।';
  const result = applyPronunciationRules(displayScript, rules, 'bilingual');

  assert.match(result.ttsText, /LY-den-frost/);
  assert.match(result.ttsText, /विद्-युत/);
  assert.match(result.ttsText, /ionosphere/); // disabled rule untouched
  assert.deepEqual(result.appliedTerms, ['Leidenfrost', 'विद्युत']);
  assert.match(result.pronunciationPrompt, /Pronunciation guide:/);
  assert.match(result.pronunciationPrompt, /ˈlaɪdənfrɒst/);
  // Original display script stays untouched
  assert.match(displayScript, /Leidenfrost/);
});

test('splitScriptIntoSegments parses [EMOTION] tags cleanly and strips inline tags for display', () => {
  const script = `[CURIOUS] This lightning shoots upward.
[CHALLENGING] Wait, isn't lightning supposed to strike the ground?
[AWE] <sigh> Above the storm, blue jets pierce the stratosphere.`;

  const segments = splitScriptIntoSegments(script);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].emotion, 'CURIOUS');
  assert.equal(segments[0].displayText, 'This lightning shoots upward.');
  assert.equal(segments[1].emotion, 'CHALLENGING');
  assert.equal(segments[2].emotion, 'AWE');
  assert.equal(segments[2].displayText, 'Above the storm, blue jets pierce the stratosphere.');
  assert.ok(getEmotionStyleHint('AWE')?.includes('awed'));
  assert.equal(
    stripInlinePerformanceTags('[QUIET] Listen <breath> closely |dramatic| now.'),
    'Listen closely now.'
  );

  const inlineBetween = splitScriptIntoSegments(
    '[CURIOUS] This lightning shoots upward. <breath> [AWE] Above the storm clouds.'
  );
  assert.equal(inlineBetween.length, 2);
  assert.equal(inlineBetween[0].displayText, 'This lightning shoots upward.');
  assert.equal(inlineBetween[1].emotion, 'AWE');
  assert.equal(inlineBetween[1].rawText, '<breath> Above the storm clouds.');
});

test('alignWordsToEnvelope & generateSubtitles output SRT, VTT, JSON, and Rainbow Reels ASS', () => {
  const envelope = [
    { startMs: 0, endMs: 250, speechActive: false, rmsDb: -70, duckGainDb: 0 },
    { startMs: 250, endMs: 1450, speechActive: true, rmsDb: -16, duckGainDb: -14 },
    { startMs: 1450, endMs: 1700, speechActive: false, rmsDb: -65, duckGainDb: 0 },
    { startMs: 1700, endMs: 2800, speechActive: true, rmsDb: -15, duckGainDb: -14 },
  ];

  const { wordTimings } = alignWordsToEnvelope('This lightning shoots upward into space.', 2800, envelope);
  assert.equal(wordTimings.length, 6);
  assert.ok(wordTimings[0].startMs >= 250);
  assert.ok(wordTimings[wordTimings.length - 1].endMs <= 2800);
  for (let i = 1; i < wordTimings.length; i += 1) {
    assert.ok(wordTimings[i].startMs >= wordTimings[i - 1].startMs);
  }

  const srt = generateSubtitles({ wordTimings, format: 'srt', preset: 'rainbow_reels', maxLines: 2 });
  assert.match(srt, /1\n\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/);
  assert.match(srt, /THIS LIGHTNING/);

  const vtt = generateSubtitles({ wordTimings, format: 'vtt', preset: 'clean_editorial' });
  assert.match(vtt, /^WEBVTT/);

  const ass = generateSubtitles({
    wordTimings,
    format: 'ass',
    preset: 'rainbow_reels',
    maxLines: 3,
    maxCharsPerLine: 20,
  });
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /PlayResY: 1920/);
  assert.match(ass, /&H00FFE500/); // cyan active highlight
  assert.match(ass, /&H00FFFFFF/); // white base text
  assert.match(ass, /\{\\kf\d+\}/); // karaoke highlight tags

  const jsonStr = generateSubtitles({ wordTimings, format: 'json', preset: 'rainbow_reels' });
  const parsed = JSON.parse(jsonStr);
  assert.equal(parsed.wordTimings.length, 6);
  assert.ok(Array.isArray(parsed.phrases) && parsed.phrases.length >= 1);
});

test('wavAudio pipeline parses, trims silence, resamples 24kHz->48kHz, normalizes, time-stretches, and stitches', () => {
  // 24kHz mono sine wave with leading and trailing silence
  const leadSilence = new Int16Array(2400); // 100ms
  const toneSamples = new Int16Array(24000); // 1s at 24kHz
  for (let i = 0; i < toneSamples.length; i += 1) {
    toneSamples[i] = Math.round(4000 * Math.sin((2 * Math.PI * 220 * i) / 24000));
  }
  const combined = new Int16Array(leadSilence.length * 2 + toneSamples.length);
  combined.set(leadSilence, 0);
  combined.set(toneSamples, leadSilence.length);
  combined.set(leadSilence, leadSilence.length + toneSamples.length);

  const rawWav = encodeWavBuffer(combined, 24000, 1);
  const parsed = parseWavBuffer(rawWav);
  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.channels, 1);

  const trimmed = trimSilenceMono(parsed.pcm, 24000, -42, 20);
  assert.ok(trimmed.length < combined.length);

  const normalized = normalizeMonoPcm(trimmed);
  let peak = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    peak = Math.max(peak, Math.abs(normalized[i]));
  }
  assert.ok(peak > 6000 && peak <= 32767);

  const mastered = applyMasteringPresetMono(normalized, 24000, 'instagram_reel');
  assert.equal(mastered.length, normalized.length);

  const upsampled = resampleMonoPcm(normalized, 24000, 48000);
  assert.ok(Math.abs(upsampled.length - normalized.length * 2) <= 4);

  const processed = processWavAudio(rawWav, {
    targetSampleRate: 48000,
    targetChannels: 1,
    trimSilence: true,
    normalize: true,
    masteringPreset: 'youtube_narration',
  });
  assert.equal(processed.sampleRate, 48000);
  assert.equal(processed.channels, 1);
  assert.equal(processed.wavBuffer.toString('ascii', 0, 4), 'RIFF');
  assert.ok(processed.speechEnvelope.some((f) => f.speechActive));

  const stretched = timeStretchMonoPcm(upsampled, 48000, 1.25);
  assert.ok(stretched.length < upsampled.length * 0.9);

  const seg1 = makeSineWav(24000, 0.4, 220);
  const seg2 = makeSineWav(24000, 0.5, 330);
  const stitched = stitchWavBuffers([seg1, seg2], 120, 48000, 1);
  assert.equal(stitched.offsetsMs.length, 2);
  assert.ok(stitched.offsetsMs[1].startMs > stitched.offsetsMs[0].endMs);
  assert.ok(stitched.durationMs >= 900);

  const env = extractSpeechEnvelope(upsampled, 48000, 1, 25);
  assert.ok(env.length > 10);

  const peaks = extractWaveformPeaks(upsampled, 1, 80);
  assert.equal(peaks.length, 80);
  assert.ok(peaks.every((p) => p >= 0.04 && p <= 1));
});

test('splitLongScriptIntoChunks splits >10,000 char scripts cleanly and keeps bracket cues on high-quota standard model', () => {
  const paragraph = 'This lightning shoots upward into the stratosphere. '.repeat(45);
  const longScript = [paragraph, paragraph, paragraph, paragraph, paragraph].join('\n\n');
  assert.ok(longScript.length > 10000);

  const chunks = splitLongScriptIntoChunks(longScript, 3500);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((c) => c.length <= 3500 && c.length > 0));

  const standardBracketModel = selectTtsModel({
    mode: 'single',
    modelTier: 'standard',
    text: '[CURIOUS] Why does lightning shoot upward above thunderclouds?',
  });
  assert.equal(standardBracketModel, 'gemini-3.8-flash-lite-tts');
});

test('generate utility normalizes word-level start/end offsets and waveformPeaks from GenerateResponsePayload', async () => {
  const mockPayload: GenerateRequestPayload = {
    mode: 'single',
    language: 'en',
    modelTier: 'standard',
    text: 'This lightning shoots upward.',
    voiceName: 'Charon',
    stylePrompt: 'Curious narrator',
    speed: 1.0,
  };

  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        clipId: 'clip_test_1',
        audioBase64: 'UklGRg==',
        mimeType: 'audio/wav',
        modelUsed: 'gemini-3.8-flash-lite-tts',
        durationEstimateSec: 1.4,
        durationMs: 1400,
        wordTimings: [
          { word: 'This', startMs: 0, endMs: 220 },
          { word: 'lightning', startMs: 240, endMs: 650 },
          { word: 'shoots', startMs: 670, endMs: 960 },
          { word: 'upward.', startMs: 980, endMs: 1380 },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const result = await generate(mockPayload, fakeFetch);
  assert.equal(result.modelUsed, 'gemini-3.8-flash-lite-tts');
  assert.equal(result.timingSource, 'forced_alignment');
  assert.equal(result.wordTimings?.length, 4);
  assert.deepEqual(result.wordTimings?.[1], {
    word: 'lightning',
    startMs: 240,
    endMs: 650,
    startSeconds: 0.24,
    endSeconds: 0.65,
  });
  assert.ok(Array.isArray(result.waveformPeaks) && result.waveformPeaks.length === 120);

  const directNormalized = normalizeWordTimings([
    { word: 'Hello', startMs: 100, endMs: 420, startSeconds: 0.1, endSeconds: 0.42 },
  ]);
  assert.equal(directNormalized[0].startSeconds, 0.1);
  assert.equal(directNormalized[0].endSeconds, 0.42);
});

test('quotaError detects nested 429 / quota / rate-limit errors, tracks cooldowns, and never maps 429 to INVALID_ARGUMENT', () => {
  clearModelCooldowns();

  const nestedCauseErr = {
    message: 'Request failed',
    cause: {
      response: {
        data: {
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'You exceeded your current quota. Please retry in 45s.',
          },
        },
      },
    },
  };
  assert.equal(isQuotaOrRateError(nestedCauseErr), true);
  assert.equal(extractRetryAfterSeconds(nestedCauseErr), 45);

  const mapped429 = mapApiError(nestedCauseErr);
  assert.equal(mapped429.status, 429);
  assert.equal(mapped429.error_code, 'RESOURCE_EXHAUSTED');
  assert.equal(mapped429.retryable, true);
  assert.equal(mapped429.retryAfterSeconds, 45);

  const rateLimitStrErr = new Error('Provider rate limit exceeded for tier');
  assert.equal(isQuotaOrRateError(rateLimitStrErr), true);
  assert.equal(mapApiError(rateLimitStrErr).error_code, 'RESOURCE_EXHAUSTED');

  const qErr = new QuotaExhaustedError({
    attemptedModels: ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'],
    retryAfterSeconds: 120,
  });
  const qMapped = mapApiError(qErr);
  assert.equal(qMapped.status, 429);
  assert.equal(qMapped.error_code, 'RESOURCE_EXHAUSTED');
  assert.deepEqual(qMapped.attemptedModels, [
    'gemini-3.8-flash-lite-tts',
    'gemini-2.5-flash-preview-tts',
  ]);

  const badInputErr = new InputValidationError('Empty script');
  assert.equal(mapApiError(badInputErr).status, 400);
  assert.equal(mapApiError(badInputErr).error_code, 'INVALID_ARGUMENT');

  markModelCooldown('gemini-3.8-flash-lite-tts', 30);
  assert.equal(isModelOnCooldown('gemini-3.8-flash-lite-tts'), true);
  clearModelCooldowns();
  assert.equal(isModelOnCooldown('gemini-3.8-flash-lite-tts'), false);
});

test('alignWordsToWavPcm performs real PCM forced alignment and generate_subtitles respects maxLines & maxDurationSeconds', () => {
  const sampleRate = 24000;
  const totalSamples = sampleRate * 2; // 2.0s
  const pcm = new Int16Array(totalSamples);

  // Create two distinct voiced pulses separated by a quiet silence gap:
  // Pulse 1: 0.10s..0.80s ("Hello world")
  // Silence: 0.80s..1.10s
  // Pulse 2: 1.10s..1.85s ("Svara speaks")
  for (let i = Math.round(0.1 * sampleRate); i < Math.round(0.8 * sampleRate); i += 1) {
    pcm[i] = Math.round(12000 * Math.sin((2 * Math.PI * 240 * i) / sampleRate));
  }
  for (let i = Math.round(1.1 * sampleRate); i < Math.round(1.85 * sampleRate); i += 1) {
    pcm[i] = Math.round(12000 * Math.sin((2 * Math.PI * 260 * i) / sampleRate));
  }

  const aligned = alignWordsToWavPcm('Hello world, Svara speaks!', pcm, sampleRate, 1);
  assert.equal(aligned.timingSource, 'forced_alignment');
  assert.ok(aligned.timingConfidence >= 0.75);
  assert.equal(aligned.wordTimings.length, 4);
  assert.ok(aligned.wordTimings[0].startMs >= 80);
  assert.ok(aligned.wordTimings[2].startMs >= 1050);

  const srt = generate_subtitles({
    wordTimings: aligned.wordTimings,
    format: 'srt',
    preset: 'clean_editorial',
    maxLines: 1,
    maxDurationSeconds: 1.0,
  });
  assert.match(srt, /-->/);
  assert.match(srt, /Hello world,/);

  const vtt = generate_subtitles({
    wordTimings: aligned.wordTimings,
    format: 'vtt',
    maxLines: 2,
    maxDurationSeconds: 1.5,
  });
  assert.match(vtt, /^WEBVTT/);
});

test('splitLongScriptIntoChunkPlans preserves paragraph pauses and active [EMOTION] tags', () => {
  const longPara = 'Lightning rises upward from thunderclouds toward the ionosphere. '.repeat(70);
  const script = `[CURIOUS] ${longPara}\n\n[AWE] Above the storm, blue jets pierce the stratosphere.`;
  const plans = splitLongScriptIntoChunkPlans(script, 1500);
  assert.ok(plans.length >= 3);
  assert.equal(plans[0].emotion, 'CURIOUS');
  assert.equal(plans[plans.length - 1].emotion, 'AWE');
  assert.ok(plans[0].breakAfterMs > 0);
  assert.equal(plans[plans.length - 1].breakAfterMs, 0);
});

test('generateWordLevelSrt and generate_subtitles granularity="word" produce 1 word per SRT cue with exact startMs/endMs', () => {
  const wordTimings = [
    { word: 'Blue', startMs: 120, endMs: 410, startSeconds: 0.12, endSeconds: 0.41 },
    { word: 'jets', startMs: 410, endMs: 780, startSeconds: 0.41, endSeconds: 0.78 },
    { word: 'pierce', startMs: 780, endMs: 1120, startSeconds: 0.78, endSeconds: 1.12 },
    { word: 'clouds.', startMs: 1120, endMs: 1580, startSeconds: 1.12, endSeconds: 1.58 },
  ];

  const directSrt = generateWordLevelSrt(wordTimings);
  const viaOpts = generate_subtitles({
    wordTimings,
    format: 'srt',
    granularity: 'word',
  });
  const viaAlias = generate_subtitles({
    wordTimings,
    format: 'srt',
    wordLevel: true,
    preset: 'clean_editorial',
  });

  assert.equal(directSrt, viaOpts);
  assert.equal(viaOpts, viaAlias);
  const blocks = directSrt.split('\n\n');
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0], '1\n00:00:00,120 --> 00:00:00,410\nBlue');
  assert.equal(blocks[1], '2\n00:00:00,410 --> 00:00:00,780\njets');
  assert.equal(blocks[3], '4\n00:00:01,120 --> 00:00:01,580\nclouds.');
});

test('generate utility derives word-level startMs/endMs when omitted and attaches wordSrt when includeWordLevelSrt is true', async () => {
  const payload: GenerateRequestPayload = {
    mode: 'single',
    language: 'en',
    modelTier: 'standard',
    text: 'Svara creates crisp captions.',
    voiceName: 'Charon',
    stylePrompt: 'Clear documentary',
    speed: 1.0,
    includeWordLevelSrt: true,
  };

  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        clipId: 'clip_word_srt_fallback',
        audioBase64: 'UklGRg==',
        mimeType: 'audio/wav',
        modelUsed: 'gemini-2.5-flash-preview-tts',
        durationEstimateSec: 2.0,
        durationMs: 2000,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const result = await generate(payload, fakeFetch);
  assert.equal(result.wordTimings?.length, 4);
  assert.ok(typeof result.wordTimings?.[0]?.startMs === 'number');
  assert.ok(typeof result.wordTimings?.[0]?.endMs === 'number');
  assert.ok((result.wordTimings?.[0]?.endMs ?? 0) > (result.wordTimings?.[0]?.startMs ?? 0));
  assert.ok(result.wordSrt?.includes('1\n00:00:00,'));
  assert.ok(result.wordSrt?.includes('Svara'));
  assert.ok(result.wordSrt?.includes('captions.'));
});

test('OpenAPI spec and AI plugin manifest expose all Svara Studio capabilities', () => {
  const manifest = buildAiPluginManifest('https://svara.example.com/');
  assert.equal(manifest.schema_version, 'v1');
  assert.equal(manifest.api.url, 'https://svara.example.com/openapi.json');

  const spec = buildOpenApiSpec('https://svara.example.com');
  assert.equal(spec.openapi, '3.1.0');
  const paths = Object.keys(spec.paths);
  for (const requiredPath of [
    '/api/voices',
    '/api/tts/generate',
    '/api/tts/segments/regenerate',
    '/api/clips/{id}',
    '/api/clips/{id}/subtitles/{format}',
    '/api/subtitles',
    '/api/script/translate',
    '/api/script/localize',
    '/api/audio/transcribe',
    '/api/audio/analyze-voice',
    '/api/audio/match-duration',
    '/api/audio/replace-segment',
    '/api/pronunciations',
    '/api/presets',
    '/api/projects',
    '/api/projects/{id}/export',
  ]) {
    assert.ok(paths.includes(requiredPath), `Missing OpenAPI path ${requiredPath}`);
  }
});

test('keylessTts strips performance tags, splits Hinglish/long scripts cleanly, and maps personas', () => {
  const cleaned = stripTagsForKeylessTts('[CURIOUS] Hello creators! <breath> |yeah| Listen closely.');
  assert.equal(cleaned, 'Hello creators! , yeah, Listen closely.');

  const hinglishChunks = splitTextForKeylessChunks(
    'Hey everyone, आज के episode में हम बात करेंगे AI voice tech के बारे में!',
    'bilingual',
    175
  );
  assert.ok(hinglishChunks.length >= 3);
  assert.equal(hinglishChunks[0].langHint, 'en');
  assert.equal(hinglishChunks[1].langHint, 'hi');
  assert.equal(hinglishChunks[2].langHint, 'en');

  const longChunks = splitTextForKeylessChunks(
    'This science documentary explores blue jets above thunderclouds. '.repeat(10),
    'en',
    160
  );
  assert.ok(longChunks.length >= 4);
  assert.ok(longChunks.every((c) => c.text.length <= 160 && c.langHint === 'en'));

  const ethanProfile = resolveKeylessVoiceProfile({
    voiceId: 'ethan',
    voiceName: 'Charon',
    language: 'en',
    pitchRegister: 'deep',
  });
  assert.equal(ethanProfile.tiktokVoice, 'en_male_narration');
  assert.ok(ethanProfile.pitchFactor < 0.9);

  const arthurProfile = resolveKeylessVoiceProfile({
    voiceId: 'arthur',
    voiceName: 'Fenrir',
    language: 'en',
    pitchRegister: 'balanced',
  });
  assert.equal(arthurProfile.tiktokVoice, 'en_uk_003');
  assert.equal(arthurProfile.googleEnglishLang, 'en-GB');

  assert.equal(
    selectTtsModel({ mode: 'single', modelTier: 'keyless', text: 'Hello Svara Studio' }),
    'keyless:edge-neural'
  );
  assert.equal(
    selectTtsModel({ mode: 'single', modelTier: 'keyless', text: 'नमस्ते स्वरा स्टूडियो' }),
    'keyless:edge-neural'
  );

  const edgeHiMale = resolveEdgeVoiceProfile({
    voiceId: 'aarav',
    language: 'hi',
    text: 'नमस्ते अर्जुन',
  });
  const edgeHiFemale = resolveEdgeVoiceProfile({
    voiceId: 'meera',
    language: 'hi',
    text: 'अर्जुन, मुझे पता है',
  });
  const edgeEnMale = resolveEdgeVoiceProfile({
    voiceId: 'arthur',
    language: 'en',
    text: 'Welcome back to Svara Studio.',
  });
  assert.equal(edgeHiMale.edgeVoice, 'hi-IN-MadhurNeural');
  assert.equal(edgeHiFemale.edgeVoice, 'hi-IN-SwaraNeural');
  assert.equal(edgeEnMale.edgeVoice, 'en-GB-RyanNeural');
  assert.equal(escapeXmlForSsml('A & B <tag> "ok"'), 'A &amp; B &lt;tag&gt; &quot;ok&quot;');
});

test('Web Speech fallback prepares local tracks, word timings, SRT, and pitch cleanly', async () => {
  assert.equal(
    selectTtsModel({ mode: 'single', modelTier: 'webspeech', text: 'Offline narration check' }),
    'webspeech:os-voice'
  );
  assert.equal(
    stripTagsForWebSpeech('[AWE] Welcome creators! <breath> |yeah| Let us begin.'),
    'Welcome creators! , yeah, Let us begin.'
  );
  assert.ok(computeWebSpeechPitch('deep') < 0.9);
  assert.ok(computeWebSpeechPitch('bright') > 1.1);

  const wsResult = await synthesizeWithWebSpeech({
    mode: 'single',
    language: 'en',
    modelTier: 'webspeech',
    text: '[CURIOUS] Offline voices still create live word timings.',
    voiceName: 'Charon',
    voiceId: 'ethan',
    stylePrompt: 'Calm',
    speed: 1.0,
  });

  assert.equal(wsResult.isLocalWebSpeech, true);
  assert.equal(wsResult.modelUsed, 'webspeech:os-voice');
  assert.equal(wsResult.timingSource, 'estimated');
  assert.ok((wsResult.wordTimings?.length ?? 0) >= 6);
  assert.ok(Array.isArray(wsResult.waveformPeaks) && wsResult.waveformPeaks.length === 120);
  assert.ok(wsResult.wordSrt?.includes('Offline'));
});

test('ConnectionStatusBadge switches to Offline Mode when offline, falling back, or webspeech active', () => {
  const baseHealth: ProviderHealthSnapshot = {
    ok: true,
    browserOnline: true,
    serverReachable: true,
    webSpeechSupported: true,
    providers: { gemini: true, openai: false, elevenlabs: false, keyless: true },
    lastCheckedAt: new Date().toISOString(),
    fallbackActive: false,
  };

  assert.equal(deriveHeaderConnectionMode(baseHealth, 'standard').mode, 'cloud');
  assert.equal(deriveHeaderConnectionMode(baseHealth, 'keyless').mode, 'keyless');
  assert.equal(deriveHeaderConnectionMode(baseHealth, 'webspeech').label, 'Offline Mode');
  assert.equal(
    deriveHeaderConnectionMode({ ...baseHealth, fallbackActive: true }, 'standard').label,
    'Offline Mode'
  );
  assert.equal(
    deriveHeaderConnectionMode({ ...baseHealth, browserOnline: false }, 'standard').label,
    'Offline Mode'
  );
});

test('Voice cloning DSP extracts F0 pitch register and builds persisted Clone presets', () => {
  const sampleRate = 24000;
  const totalSamples = sampleRate * 2;
  const deepPcm = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    // 120 Hz fundamental voiced tone
    deepPcm[i] = Math.round(9000 * Math.sin((2 * Math.PI * 120 * i) / sampleRate));
  }

  const metrics = extractAcousticProfileFromPcm(deepPcm, sampleRate, 2000);
  assert.ok(metrics.pitchHz >= 110 && metrics.pitchHz <= 130, `Got ${metrics.pitchHz}Hz`);
  assert.equal(metrics.pitchRegister, 'deep');

  const clonePreset = buildClonePresetFromMetrics({
    presetName: 'Rohan Narration',
    language: 'bilingual',
    metrics,
  });
  assert.equal(clonePreset.isClone, true);
  assert.equal(clonePreset.name, 'Clone — Rohan Narration');
  assert.equal(clonePreset.pitchRegister, 'deep');
  assert.ok(clonePreset.cloneAcousticProfile?.pitchHz);
});

test('parseScreenplayScript parses structured scenes and shorthand Hindi/English multi-take scripts while separating acting notes', () => {
  const shorthandScript = `
p1_naina_1 — naina (meera) — trailing off at the end

अर्जुन, मुझे पता है तुम क्या सोच रहे हो। मुझे ख़ुद कल शाम तक नहीं पता था।

p1_arjun_1 — arjun (aarav)

नैना, तुम्हें एक्सप्लेन करने की ज़रूरत नहीं है। कॉन्ग्रैचुलेशन्स।

p1_khanna_ph — khanna (vikram) — MUFFLED phone voice, half-whispered

उसे तारीख़ पता चल गई है।
`;

  const shParsed = parseScreenplayScript(shorthandScript);
  assert.equal(shParsed.errors.length, 0);
  assert.equal(shParsed.dialogueCount, 3);
  assert.equal(shParsed.speakers.length, 3);
  assert.deepEqual(
    shParsed.speakers.map((s) => s.voiceId),
    ['meera', 'aarav', 'vikram']
  );
  assert.equal(shParsed.dialogueLines[0].takeId, 'p1_naina_1');
  assert.equal(shParsed.dialogueLines[0].direction, 'trailing off at the end');
  assert.ok(!shParsed.dialogueLines[0].text.includes('trailing off'));
  assert.equal(shParsed.dialogueLines[2].takeId, 'p1_khanna_ph');
  assert.ok(shParsed.dialogueLines[2].direction?.includes('MUFFLED'));
  assert.equal(shParsed.voiceProfiles.length, 3);

  const structuredScript = `
SCENE: OFFICE_CABIN
MOOD: TENSE
AMBIENCE: AC_HUM

TAKE: p1_arjun_01
CHARACTER: Arjun
VOICE: aarav
EMOTION: restrained frustration
TEXT: सर, मैं प्रमोशन के बारे में बात करने नहीं आया।

PAUSE: 2.0
ACTION: Arjun looks toward the closed office door.

TAKE: p1_khanna_01
CHARACTER: Khanna
VOICE: vikram
EMOTION: controlled suspicion
TEXT: तो फिर किस बारे में बात करनी है?
`;

  const stParsed = parseScreenplayScript(structuredScript);
  assert.equal(stParsed.errors.length, 0);
  assert.equal(stParsed.sceneId, 'office_cabin');
  assert.equal(stParsed.mood, 'TENSE');
  assert.equal(stParsed.ambience, 'AC_HUM');
  assert.equal(stParsed.dialogueCount, 2);
  assert.equal(stParsed.pauseCount, 1);
  assert.equal(stParsed.actionCount, 1);
  assert.equal(stParsed.dialogueLines[1].type, 'pause');
  assert.equal(stParsed.dialogueLines[1].pauseSeconds, 2.0);
  assert.equal(stParsed.dialogueLines[2].type, 'action');
  assert.equal(stParsed.dialogueLines[2].actionText, 'Arjun looks toward the closed office door.');

  // Duplicate takeId detection
  const dupParsed = parseScreenplayScript(`
p1_dup — arjun (aarav)
First line
p1_dup — khanna (vikram)
Second line
`);
  assert.ok(dupParsed.errors.some((e) => e.includes("Duplicate takeId 'p1_dup'")));
});

test('analyzeDialoguePacing computes advisory metrics without mutating script lines', () => {
  const rapidLines = Array.from({ length: 8 }, (_, idx) => ({
    id: `line-${idx}`,
    type: 'dialogue' as const,
    takeId: `t_${idx}`,
    speakerKey: idx % 2 === 0 ? 'arjun' : 'khanna',
    text: 'Wait what?',
  }));
  const snapshot = JSON.stringify(rapidLines);
  const report = analyzeDialoguePacing(rapidLines);

  assert.equal(JSON.stringify(rapidLines), snapshot);
  assert.equal(report.totalTurns, 8);
  assert.equal(report.shortTurnCount, 8);
  assert.equal(report.pauseCount, 0);
  assert.ok(report.speakerChangesPerMinute > 16);
  assert.ok(report.advisories.length >= 2);
});

test('ffmpegBinary resolves bundled ffmpeg-static executable cleanly', () => {
  const resolved = resolveFfmpegBinary();
  const availability = checkFfmpegAvailable();
  assert.equal(availability.available, true);
  assert.ok(['ffmpeg-static', 'env', 'system-path'].includes(resolved.source));
  assert.equal(resolved.source, 'ffmpeg-static');
});

test('stitchSceneTimelineWav inserts digital silence intervals and shifts downstream offsets accurately', () => {
  const take1 = makeSineWav(48000, 0.5, 220, 9000);
  const take2 = makeSineWav(48000, 0.5, 330, 9000);
  const stitched = stitchSceneTimelineWav(
    [
      { type: 'audio', wavBuffer: take1, takeId: 'p1_arjun_1' },
      { type: 'silence', durationMs: 1500 },
      { type: 'audio', wavBuffer: take2, takeId: 'p1_khanna_1' },
    ],
    48000,
    1
  );

  assert.equal(stitched.offsets.length, 3);
  assert.equal(stitched.offsets[0].type, 'audio');
  assert.equal(stitched.offsets[1].type, 'silence');
  assert.ok(stitched.offsets[1].durationMs >= 1490 && stitched.offsets[1].durationMs <= 1510);
  assert.equal(stitched.offsets[2].type, 'audio');
  assert.ok(stitched.offsets[2].startMs >= stitched.offsets[0].endMs + 1490);
  assert.ok(stitched.durationMs >= 2400);
});

test('validateGeneratePayload, buildWebSpeechScript, and OpenAPI spec support v2.4.0 screenplay endpoints', () => {
  assert.equal(
    validateGeneratePayload({
      mode: 'multi',
      formattedScript: 'p1_a_1 — arjun (aarav)\nHello there.',
    }).valid,
    true
  );
  assert.equal(
    validateGeneratePayload({
      mode: 'multi',
      dialogueLines: [
        { id: '1', type: 'dialogue', speakerKey: 'arjun', text: 'Line one' },
      ],
      speakerList: [
        { id: 'arjun', name: 'Arjun', voiceId: 'aarav', baseVoice: 'Puck', style: 'Calm' },
      ],
    }).valid,
    true
  );

  const webSpeechSpoken = buildWebSpeechScript({
    mode: 'multi',
    text: '',
    formattedScript: `
TAKE: t1
CHARACTER: Arjun
VOICE: aarav
TEXT: Check the file date.

PAUSE: 2.0
ACTION: Arjun closes the laptop.

TAKE: t2
CHARACTER: Naina
VOICE: meera
TEXT: I already checked it.
`,
  });
  assert.ok(webSpeechSpoken.includes('Arjun: Check the file date.'));
  assert.ok(webSpeechSpoken.includes('Naina: I already checked it.'));
  assert.ok(!webSpeechSpoken.includes('closes the laptop'));

  const spec = buildOpenApiSpec('https://svara.example.com');
  const paths = Object.keys(spec.paths);
  for (const requiredPath of [
    '/api/screenplay/parse',
    '/api/tts/takes/regenerate',
    '/api/scenes/{id}',
  ]) {
    assert.ok(paths.includes(requiredPath), `Missing v2.4.0 OpenAPI path ${requiredPath}`);
  }
});

test('geminiKeyPool parses multi-key env variables, ignores placeholders, rotates cleanly, and isolates per-key cooldowns', () => {
  const keys = parseGeminiApiKeys({
    GEMINI_API_KEY: 'MY_GEMINI_API_KEY',
    GEMINI_API_KEYS: 'AIzaTestKeyOne1111, AIzaTestKeyTwo2222\nAIzaTestKeyOne1111',
    GEMINI_API_KEY_2: 'AIzaTestKeyThree333',
    GEMINI_API_KEY_5: 'AIzaTestKeyFive5555',
    API_KEY: 'short',
  });
  assert.deepEqual(keys, [
    'AIzaTestKeyOne1111',
    'AIzaTestKeyTwo2222',
    'AIzaTestKeyThree333',
    'AIzaTestKeyFive5555',
  ]);

  assert.equal(isInvalidApiKeyError({ status: 403, message: 'PERMISSION_DENIED' }), true);
  assert.equal(isInvalidApiKeyError({ message: 'API_KEY_INVALID' }), true);
  assert.equal(isInvalidApiKeyError({ status: 429, message: 'RESOURCE_EXHAUSTED' }), false);

  clearModelCooldowns();
  markModelCooldown('key#0:gemini-3.8-flash-lite-tts', 60);
  assert.equal(isModelOnCooldown('key#0:gemini-3.8-flash-lite-tts'), true);
  assert.equal(isModelOnCooldown('key#1:gemini-3.8-flash-lite-tts'), false);
  clearModelCooldowns();

  const prevKeys = process.env.GEMINI_API_KEYS;
  try {
    process.env.GEMINI_API_KEYS = 'AIzaRotKeyAlpha111,AIzaRotKeyBeta222,AIzaRotKeyGamma333';
    const firstOrder = getOrderedGeminiPool(true).map((e) => e.keyIndex);
    const secondOrder = getOrderedGeminiPool(true).map((e) => e.keyIndex);
    assert.equal(firstOrder.length >= 3, true);
    assert.notEqual(firstOrder[0], secondOrder[0]);
  } finally {
    if (prevKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevKeys;
  }
});






