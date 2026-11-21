export type LanguageMode = 'en' | 'hi' | 'bilingual';
export type StudioMode = 'single' | 'multi';
export type EngineTier = 'standard' | 'expressive' | 'keyless' | 'webspeech';
export type PrebuiltVoiceName = 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
export type PitchRegister = 'deep' | 'balanced' | 'bright';
export type EmotionIntensity = 'subtle' | 'natural' | 'dramatic';

export type AudioFormat = 'wav' | 'mp3' | 'm4a' | 'flac';
export type SampleRateHz = 24000 | 44100 | 48000;
export type ChannelCount = 1 | 2;
export type MasteringPreset =
  | 'none'
  | 'youtube_narration'
  | 'instagram_reel'
  | 'podcast'
  | 'audiobook';
export type FitMode = 'natural' | 'tight' | 'stretch';
export type SubtitleFormat = 'srt' | 'vtt' | 'ass' | 'json';
export type SubtitleGranularity = 'phrase' | 'word';
export type SubtitlePreset = 'rainbow_reels' | 'clean_editorial';
export type TimingSource = 'provider' | 'forced_alignment' | 'estimated';

export type VoiceCategory =
  | 'Narration'
  | 'Conversational'
  | 'Characters'
  | 'News & Anchor'
  | 'Wellness';

export interface VoicePreset {
  id: string;
  name: string;
  roleTitle: string;
  baseVoice: PrebuiltVoiceName;
  language: 'English' | 'Hindi' | 'Bilingual';
  category: VoiceCategory;
  gender: 'Male' | 'Female' | 'Neutral';
  accent: string;
  description: string;
  defaultStyle: string;
  sampleText: string;
  sampleLanguage: LanguageMode;
  portraitUrl?: string;
}

export interface PronunciationEntry {
  id: string;
  term: string;
  phonetic: string;
  ipa?: string;
  language: LanguageMode;
  notes?: string;
  enabled: boolean;
  createdAt: string;
}

export interface ExpressiveControls {
  energy?: number; // 0..100
  warmth?: number; // 0..100
  authority?: number; // 0..100
  curiosity?: number; // 0..100
  dramaticTension?: number; // 0..100
  pace?: number; // 0..100
  pauseStrength?: number; // 0..100
  smile?: number; // 0..100
  whisper?: number; // 0..100
}

export interface WordTiming {
  word: string;
  startMs: number;
  endMs: number;
  startSeconds: number;
  endSeconds: number;
  segmentIndex?: number;
  emotion?: string;
}

export interface PhraseTiming {
  text: string;
  startMs: number;
  endMs: number;
  words: WordTiming[];
}

export interface SpeechEnvelopeInterval {
  startMs: number;
  endMs: number;
  speechActive: boolean;
  rmsDb: number;
  duckGainDb: number;
}

export interface SpeechSegmentMeta {
  index: number;
  text: string;
  emotion?: string;
  clipId: string;
  audioUrl: string;
  durationMs: number;
  startMs: number;
  endMs: number;
}

export type MultiSpeechOutputMode = 'both' | 'single_wav' | 'multi_named_wavs';

export type TakeStatus = 'complete' | 'failed' | 'needs_review';

export interface CharacterVoiceProfile {
  id: string;
  characterName: string;
  voiceId: string;
  baseVoice: PrebuiltVoiceName;
  preferredProvider?: 'auto' | 'gemini' | 'keyless' | 'openai' | 'elevenlabs';
  modelVersion?: string;
  pitchRegister: PitchRegister;
  speed: number;
  defaultStyle: string;
  seed?: number;
  pronunciationIds?: string[];
}

export interface DialogueLine {
  id: string;
  type?: 'dialogue' | 'pause' | 'action';
  takeId?: string;
  speakerKey: string; // Character key e.g. 'naina', 'arjun', 'khanna', 'A', 'B'
  text: string;
  emotion?: string;
  direction?: string;
  pauseSeconds?: number;
  actionText?: string;
}

export interface SpeakerConfig {
  id?: string;
  voiceProfileId?: string;
  name: string;
  voiceId: string;
  baseVoice: PrebuiltVoiceName;
  style: string;
  pitchRegister?: PitchRegister;
  speed?: number;
  seed?: number;
  preferredProvider?: CharacterVoiceProfile['preferredProvider'];
}

export interface AudioExportConfig {
  format?: AudioFormat;
  sampleRate?: SampleRateHz;
  channels?: ChannelCount;
  bitrateKbps?: number;
  normalize?: boolean;
  trimSilence?: boolean;
  masteringPreset?: MasteringPreset;
}

export interface GenerateRequestPayload extends AudioExportConfig {
  mode: StudioMode;
  language: LanguageMode;
  modelTier: EngineTier;
  text: string;
  voiceName: PrebuiltVoiceName;
  voiceId?: string;
  stylePrompt: string;
  customVoiceDescription?: string;
  speed: number;
  pitchRegister?: PitchRegister;
  emotionIntensity?: EmotionIntensity;
  expressiveControls?: ExpressiveControls;
  seed?: number;
  targetDurationSeconds?: number;
  durationToleranceSeconds?: number;
  fitMode?: FitMode;
  applyPronunciations?: boolean;
  pronunciationRules?: PronunciationEntry[];
  speakers?: {
    A: SpeakerConfig;
    B: SpeakerConfig;
    [key: string]: SpeakerConfig;
  };
  speakerList?: SpeakerConfig[];
  voiceProfiles?: CharacterVoiceProfile[];
  separateStems?: boolean;
  dialogueLines?: DialogueLine[];
  formattedScript?: string;
  outputMode?: MultiSpeechOutputMode;
  sceneId?: string;
  strictVoiceConsistency?: boolean;
  segmentMode?: boolean;
  projectId?: string;
  returnWordTimings?: boolean;
  returnWaveformPeaks?: boolean;
  includeWordLevelSrt?: boolean;
}

export interface TakeVersionEntry {
  version: number;
  clipId: string;
  audioUrl: string;
  downloadUrl: string;
  durationMs: number;
  modelUsed: string;
  text: string;
  direction?: string;
  createdAt: string;
}

export interface SynthesizedTakeRecord {
  index: number;
  takeId: string;
  takeVersion: number;
  previousVersions?: TakeVersionEntry[];
  fileName: string;
  sceneId: string;
  speakerKey: string;
  speakerName: string;
  voiceProfileId: string;
  voiceId: string;
  modelUsed: string;
  direction?: string;
  text: string;
  clipId: string;
  audioUrl: string;
  downloadUrl: string;
  durationMs: number;
  timelineStartMs: number;
  timingSource: TimingSource;
  timingConfidence: number;
  wordTimings: WordTiming[];
  status: TakeStatus;
  consistencyWarning?: string;
  error?: string;
}

export interface SceneTimelineEntry {
  type: 'dialogue' | 'pause' | 'action';
  sceneId: string;
  takeId?: string;
  takeVersion?: number;
  speaker?: string;
  voiceProfileId?: string;
  audioUrl?: string;
  startMs: number;
  durationMs: number;
  startMode?: 'absolute' | 'after_previous';
  actionText?: string;
  wordTimings?: WordTiming[];
  status?: TakeStatus;
}

export interface SceneTimelineManifest {
  projectId?: string;
  sceneId: string;
  mood?: string;
  ambience?: string;
  totalSceneDurationMs: number;
  totalDialogueDurationMs: number;
  timeline: SceneTimelineEntry[];
}

export interface DialoguePacingReport {
  totalTurns: number;
  uniqueSpeakers: number;
  estimatedDurationSec: number;
  speakerChangesPerMinute: number;
  averageTurnDurationSec: number;
  shortTurnCount: number;
  extendedMonologueCount: number;
  pauseCount: number;
  actionCount: number;
  advisories: string[];
}

export interface GenerateResponsePayload {
  clipId?: string;
  audioUrl?: string;
  downloadUrl?: string;
  audioBase64: string;
  mimeType: string;
  format?: AudioFormat;
  sampleRate?: SampleRateHz;
  channels?: ChannelCount;
  sizeBytes?: number;
  modelUsed: string;
  voiceId?: string;
  voiceName?: string;
  voiceUsed?: string;
  durationEstimateSec: number;
  durationMs?: number;
  timingSource?: TimingSource;
  timingConfidence?: number;
  wordTimings?: WordTiming[];
  phraseTimings?: PhraseTiming[];
  wordSrt?: string;
  wordSrtUrl?: string;
  speechEnvelope?: SpeechEnvelopeInterval[];
  waveformPeaks?: number[];
  segments?: SpeechSegmentMeta[];
  stems?: Array<{ speaker: string; clipId: string; audioUrl: string; durationMs: number }>;
  appliedPronunciations?: string[];
  isLocalWebSpeech?: boolean;
  localSpeechScript?: string;
  fallbackReason?: string;
  projectId?: string;
  sceneId?: string;
  outputMode?: MultiSpeechOutputMode;
  dialogueMaster?: {
    clipId: string;
    audioUrl: string;
    downloadUrl: string;
    durationMs: number;
  };
  sceneMaster?: {
    clipId: string;
    audioUrl: string;
    downloadUrl: string;
    durationMs: number;
  };
  takes?: SynthesizedTakeRecord[];
  timelineManifest?: SceneTimelineManifest;
  pacingReport?: DialoguePacingReport;
}

export interface CloneAcousticProfile {
  pitchHz: number;
  pitchRegister: PitchRegister;
  speakingWpm: number;
  warmth: number;
  brightness: number;
  energy: number;
  timbreSummary: string;
  matchedBaseVoiceName: PrebuiltVoiceName;
  source: 'dsp' | 'gemini+dsp' | 'browser-audio';
}

export interface SavedVoicePresetConfig {
  id: string;
  name: string;
  voiceId: string;
  language: LanguageMode;
  stylePrompt: string;
  customVoiceDescription?: string;
  speed: number;
  pitchRegister: PitchRegister;
  emotionIntensity: EmotionIntensity;
  expressiveControls?: ExpressiveControls;
  masteringPreset?: MasteringPreset;
  sampleRate?: SampleRateHz;
  channels?: ChannelCount;
  createdAt: string;
  isClone?: boolean;
  clonedAt?: string;
  sampleDurationMs?: number;
  cloneAcousticProfile?: CloneAcousticProfile;
}

export interface ProviderHealthSnapshot {
  ok: boolean;
  browserOnline: boolean;
  serverReachable: boolean;
  webSpeechSupported: boolean;
  providers: {
    gemini: boolean;
    geminiKeyCount?: number;
    openai: boolean;
    elevenlabs: boolean;
    keyless: boolean;
  };
  version?: string;
  build?: string;
  lastCheckedAt: string | null;
  fallbackActive: boolean;
  fallbackReason?: string | null;
  offlineReason?: string | null;
}

export interface StudioProjectClip {
  clipId: string;
  title: string;
  text: string;
  voiceId: string;
  voiceName: string;
  language: LanguageMode;
  durationMs: number;
  sampleRate: SampleRateHz;
  channels: ChannelCount;
  audioUrl: string;
  downloadUrl: string;
  order: number;
  addedAt: string;
}

export interface StudioProject {
  id: string;
  name: string;
  description?: string;
  defaultVoicePresetId?: string;
  clips: StudioProjectClip[];
  createdAt: string;
  updatedAt: string;
}

export interface HistoryItem {
  id: string;
  clipId?: string;
  audioUrl?: string;
  downloadUrl?: string;
  createdAt: string;
  mode: StudioMode;
  language: LanguageMode;
  voiceLabel: string;
  voiceId: string;
  textPreview: string;
  fullText: string;
  stylePrompt: string;
  customVoiceDescription?: string;
  speed: number;
  pitchRegister?: PitchRegister;
  emotionIntensity?: EmotionIntensity;
  sampleRate?: SampleRateHz;
  channels?: ChannelCount;
  masteringPreset?: MasteringPreset;
  modelUsed: string;
  durationSec: number;
  durationMs?: number;
  audioBase64: string;
  timingSource?: TimingSource;
  timingConfidence?: number;
  wordTimings?: WordTiming[];
  waveformPeaks?: number[];
  segments?: SpeechSegmentMeta[];
  dialogueLines?: DialogueLine[];
  speakers?: {
    A: SpeakerConfig;
    B: SpeakerConfig;
  };
}
