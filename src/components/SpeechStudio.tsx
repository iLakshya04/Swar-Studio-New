import { useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookmarkPlus,
  BookOpen,
  Captions,
  CheckCircle2,
  ClipboardPaste,
  Clock,
  Download,
  Film,
  FileJson,
  Languages,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Volume2,
  Wand2,
} from 'lucide-react';
import {
  BACKCHANNEL_TAGS,
  EMOTION_CUES,
  SAMPLE_TEMPLATES,
  TONE_PRESETS,
  VOCAL_TAGS,
  VOICE_PRESETS,
} from '../data/voices';
import type {
  ChannelCount,
  DialogueLine,
  EmotionIntensity,
  EngineTier,
  GenerateResponsePayload,
  LanguageMode,
  MasteringPreset,
  MultiSpeechOutputMode,
  PitchRegister,
  SampleRateHz,
  SavedVoicePresetConfig,
  SpeakerConfig,
  StudioMode,
  SubtitleFormat,
  SubtitleGranularity,
  VoicePreset,
} from '../types';
import { parseScreenplayRemote } from '../utils/generateClient';
import { type ParsedScreenplayResult } from '../utils/screenplayParser';
import {
  countWordsAndChars,
  detectScriptLanguage,
  insertVocalTagAtCursor,
} from '../utils/speechLogic';
import { generateSubtitles } from '../utils/subtitleGenerator';
import type { ActiveTrack } from './AudioPlayerBar';
import { InteractiveWaveform } from './InteractiveWaveform';
import { VoiceAvatar } from './VoiceAvatar';

const SAMPLE_THRILLER_SCREENPLAY = `SCENE: OFFICE_CABIN
MOOD: TENSE
AMBIENCE: AC_HUM

p1_naina_1 — naina (meera) — trailing off at the end
अर्जुन, मुझे पता है तुम क्या सोच रहे हो। मुझे ख़ुद कल शाम तक नहीं पता था। मैं चाहती थी कि पहले तुमसे बात करूँ, लेकिन…

PAUSE: 1.5
ACTION: Arjun looks toward the closed glass cabin door before replying.

p1_arjun_1 — arjun (aarav) — restrained calm
नैना, तुम्हें एक्सप्लेन करने की ज़रूरत नहीं है। कॉन्ग्रैचुलेशन्स। सीरियसली।

p1_khanna_1 — khanna (vikram) — measured corporate authority
अर्जुन, मुझे पता है आज का अनाउंसमेंट तुम्हारे लिए डिसअपॉइंटिंग था। कभी-कभी हमें ये भी देखना पड़ता है कि अगली ज़िम्मेदारी के लिए कौन तैयार है।

p1_khanna_ph — khanna (vikram) — half-whispered tense phone voice
उसे तारीख़ पता चल गई है।`;

interface SpeechStudioProps {
  mode: StudioMode;
  onModeChange: (mode: StudioMode) => void;
  language: LanguageMode;
  onLanguageChange: (lang: LanguageMode) => void;
  selectedVoice: VoicePreset;
  onSelectVoiceById: (id: string) => void;
  onOpenVoiceLibrary: () => void;
  voiceDesignMode: 'prebuilt' | 'custom';
  onVoiceDesignModeChange: (mode: 'prebuilt' | 'custom') => void;
  customVoiceDescription: string;
  onCustomVoiceDescriptionChange: (val: string) => void;
  stylePrompt: string;
  onStylePromptChange: (val: string) => void;
  speed: number;
  onSpeedChange: (val: number) => void;
  pitchRegister: PitchRegister;
  onPitchRegisterChange: (val: PitchRegister) => void;
  emotionIntensity: EmotionIntensity;
  onEmotionIntensityChange: (val: EmotionIntensity) => void;
  engineTier: EngineTier;
  onEngineTierChange: (tier: EngineTier) => void;
  sampleRate: SampleRateHz;
  onSampleRateChange: (rate: SampleRateHz) => void;
  channels: ChannelCount;
  onChannelsChange: (ch: ChannelCount) => void;
  masteringPreset: MasteringPreset;
  onMasteringPresetChange: (preset: MasteringPreset) => void;
  normalizeAudio: boolean;
  onNormalizeAudioChange: (val: boolean) => void;
  targetDurationSec: string;
  onTargetDurationSecChange: (val: string) => void;
  savedPresets: SavedVoicePresetConfig[];
  onApplySavedPreset: (presetId: string) => void;
  onSaveCurrentPreset: (name: string) => Promise<void> | void;
  activePronunciationCount: number;
  onOpenPronunciationModal: () => void;
  text: string;
  onTextChange: (val: string) => void;
  speakerList: SpeakerConfig[];
  onSpeakerListChange: (next: SpeakerConfig[]) => void;
  dialogueLines: DialogueLine[];
  onDialogueLinesChange: (lines: DialogueLine[]) => void;
  outputMode: MultiSpeechOutputMode;
  onOutputModeChange: (mode: MultiSpeechOutputMode) => void;
  sceneId: string;
  onSceneIdChange: (id: string) => void;
  sceneMood?: string;
  sceneAmbience?: string;
  onSceneMetaChange: (meta: { mood?: string; ambience?: string }) => void;
  strictVoiceConsistency: boolean;
  onStrictVoiceConsistencyChange: (val: boolean) => void;
  latestResult: GenerateResponsePayload | null;
  activeTrack: ActiveTrack | null;
  playbackCurrentTime: number;
  playbackDuration: number;
  isPlaying: boolean;
  hasAudio: boolean;
  isDark?: boolean;
  onTogglePlay: () => void;
  onSeek: (seconds: number, autoPlay?: boolean) => void;
  regeneratingSegIdx: number | null;
  onRegenerateSegment: (segmentIndex: number, nextText: string) => Promise<void> | void;
  regeneratingTakeId: string | null;
  onRegenerateTake: (params: {
    takeId: string;
    text?: string;
    direction?: string;
    voiceId?: string;
    speed?: number;
  }) => Promise<void> | void;
  onPlayUrlTrack: (params: {
    id: string;
    title: string;
    subtitle: string;
    audioUrl: string;
    downloadUrl: string;
    durationMs: number;
    wordTimings?: GenerateResponsePayload['wordTimings'];
  }) => void;
  isGenerating: boolean;
  errorMessage: string | null;
  onDismissError: () => void;
  onGenerate: () => void;
}

export function SpeechStudio({
  mode,
  onModeChange,
  language,
  onLanguageChange,
  selectedVoice,
  onSelectVoiceById,
  onOpenVoiceLibrary,
  voiceDesignMode,
  onVoiceDesignModeChange,
  customVoiceDescription,
  onCustomVoiceDescriptionChange,
  stylePrompt,
  onStylePromptChange,
  speed,
  onSpeedChange,
  pitchRegister,
  onPitchRegisterChange,
  emotionIntensity,
  onEmotionIntensityChange,
  engineTier,
  onEngineTierChange,
  sampleRate,
  onSampleRateChange,
  channels,
  onChannelsChange,
  masteringPreset,
  onMasteringPresetChange,
  normalizeAudio,
  onNormalizeAudioChange,
  targetDurationSec,
  onTargetDurationSecChange,
  savedPresets,
  onApplySavedPreset,
  onSaveCurrentPreset,
  activePronunciationCount,
  onOpenPronunciationModal,
  text,
  onTextChange,
  speakerList,
  onSpeakerListChange,
  dialogueLines,
  onDialogueLinesChange,
  outputMode,
  onOutputModeChange,
  sceneId,
  onSceneIdChange,
  sceneMood,
  sceneAmbience,
  onSceneMetaChange,
  strictVoiceConsistency,
  onStrictVoiceConsistencyChange,
  latestResult,
  activeTrack,
  playbackCurrentTime,
  playbackDuration,
  isPlaying,
  hasAudio,
  isDark = false,
  onTogglePlay,
  onSeek,
  regeneratingSegIdx,
  onRegenerateSegment,
  regeneratingTakeId,
  onRegenerateTake,
  onPlayUrlTrack,
  isGenerating,
  errorMessage,
  onDismissError,
  onGenerate,
}: SpeechStudioProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [activeLineId, setActiveLineId] = useState<string | null>(null);
  const [isTranslating, setIsTranslating] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [showPresetForm, setShowPresetForm] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');
  const [segmentEdits, setSegmentEdits] = useState<Record<number, string>>({});

  // Multi-Speech Screenplay Importer & Take Edit States
  const [showScreenplayImporter, setShowScreenplayImporter] = useState(false);
  const [rawScreenplayText, setRawScreenplayText] = useState(SAMPLE_THRILLER_SCREENPLAY);
  const [isParsingScreenplay, setIsParsingScreenplay] = useState(false);
  const [parsedPreview, setParsedPreview] = useState<ParsedScreenplayResult | null>(null);
  const [takeEdits, setTakeEdits] = useState<
    Record<string, { text?: string; direction?: string; voiceId?: string }>
  >({});

  const combinedDialogueText = dialogueLines
    .filter((l) => (l.type || 'dialogue') === 'dialogue')
    .map((l) => l.text)
    .join(' ');
  const activeTextForStats = mode === 'single' ? text : combinedDialogueText;
  const stats = countWordsAndChars(activeTextForStats);
  const detectedLang = detectScriptLanguage(activeTextForStats);

  const handleInsertTag = (tag: string) => {
    if (mode === 'single') {
      const el = textareaRef.current;
      const start = el ? el.selectionStart : text.length;
      const end = el ? el.selectionEnd : text.length;
      const { nextText, nextCursor } = insertVocalTagAtCursor(text, tag, start, end);
      onTextChange(nextText);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(nextCursor, nextCursor);
        }
      });
    } else {
      const targetId =
        activeLineId ||
        dialogueLines.find((l) => (l.type || 'dialogue') === 'dialogue')?.id;
      if (!targetId) return;
      onDialogueLinesChange(
        dialogueLines.map((line) =>
          line.id === targetId
            ? { ...line, text: `${line.text.trimEnd()}${line.text.trim() ? ' ' : ''}${tag}` }
            : line
        )
      );
    }
  };

  const handleApplyTemplate = (templateId: string) => {
    const tpl = SAMPLE_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return;
    onModeChange('single');
    onLanguageChange(tpl.language);
    onSelectVoiceById(tpl.voiceId);
    onStylePromptChange(tpl.stylePrompt);
    onTextChange(tpl.text);
    onDismissError();
    setTranslateError(null);
  };

  const handleTranslateScript = async (target: 'en' | 'hi' | 'bilingual') => {
    if (mode !== 'single' || !text.trim() || isTranslating) return;
    setIsTranslating(true);
    setTranslateError(null);
    try {
      const res = await fetch('/api/script/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, targetLanguage: target }),
      });
      const data = (await res.json()) as { translatedText?: string; error?: string };
      if (!res.ok || !data.translatedText) {
        throw new Error(data.error || 'Could not translate script.');
      }
      onTextChange(data.translatedText);
      onLanguageChange(target);
    } catch (err) {
      setTranslateError(err instanceof Error ? err.message : 'Translation failed.');
    } finally {
      setIsTranslating(false);
    }
  };

  const handleAddDialogueLine = (rowType: 'dialogue' | 'pause' | 'action' = 'dialogue') => {
    if (rowType === 'pause') {
      onDialogueLinesChange([
        ...dialogueLines,
        {
          id: `pause-${Date.now()}`,
          type: 'pause',
          speakerKey: 'pause',
          text: '',
          pauseSeconds: 1.5,
        },
      ]);
      return;
    }
    if (rowType === 'action') {
      onDialogueLinesChange([
        ...dialogueLines,
        {
          id: `action-${Date.now()}`,
          type: 'action',
          speakerKey: 'action',
          text: '',
          actionText: 'Character reacts silently.',
        },
      ]);
      return;
    }
    const lastSpeech = [...dialogueLines]
      .reverse()
      .find((l) => (l.type || 'dialogue') === 'dialogue');
    const lastIdx = lastSpeech
      ? speakerList.findIndex((s) => (s.id || s.name) === lastSpeech.speakerKey)
      : -1;
    const nextSp = speakerList[(lastIdx + 1) % Math.max(1, speakerList.length)] ?? speakerList[0];
    const nextOrd =
      dialogueLines.filter((l) => (l.type || 'dialogue') === 'dialogue').length + 1;
    const speakerSlug = (nextSp?.name || 'sp').toLowerCase().replace(/[^a-z0-9]+/g, '') || 'sp';

    onDialogueLinesChange([
      ...dialogueLines,
      {
        id: `line-${Date.now()}`,
        type: 'dialogue',
        takeId: `take_${String(nextOrd).padStart(2, '0')}_${speakerSlug}`,
        speakerKey: nextSp?.id || nextSp?.name || 'A',
        text: '',
      },
    ]);
  };

  const handleRemoveDialogueLine = (id: string) => {
    if (dialogueLines.length <= 1) return;
    onDialogueLinesChange(dialogueLines.filter((line) => line.id !== id));
  };

  const handleUpdateDialogueLine = (id: string, updates: Partial<DialogueLine>) => {
    onDialogueLinesChange(
      dialogueLines.map((line) => (line.id === id ? { ...line, ...updates } : line))
    );
  };

  const handleAddCastCharacter = () => {
    if (speakerList.length >= 12) return;
    const nextPreset = VOICE_PRESETS[speakerList.length % VOICE_PRESETS.length];
    const nextIndex = speakerList.length + 1;
    onSpeakerListChange([
      ...speakerList,
      {
        id: `char_${nextIndex}`,
        name: `Character ${nextIndex}`,
        voiceId: nextPreset.id,
        baseVoice: nextPreset.baseVoice,
        style: nextPreset.defaultStyle,
        pitchRegister: 'balanced',
        speed: 1.0,
      },
    ]);
  };

  const handleRemoveCastCharacter = (idx: number) => {
    if (speakerList.length <= 2) return;
    const removed = speakerList[idx];
    const nextList = speakerList.filter((_, i) => i !== idx);
    onSpeakerListChange(nextList);
    if (removed) {
      const removedKey = removed.id || removed.name;
      const fallbackKey = nextList[0].id || nextList[0].name;
      onDialogueLinesChange(
        dialogueLines.map((l) =>
          l.speakerKey === removedKey ? { ...l, speakerKey: fallbackKey } : l
        )
      );
    }
  };

  const handleUpdateCastMember = (
    idx: number,
    updates: Partial<SpeakerConfig>,
    selectedPresetOrClone?: string
  ) => {
    onSpeakerListChange(
      speakerList.map((sp, i) => {
        if (i !== idx) return sp;
        if (selectedPresetOrClone) {
          const clone = savedPresets.find((p) => p.id === selectedPresetOrClone);
          if (clone) {
            const matchedBase =
              VOICE_PRESETS.find((v) => v.id === clone.voiceId)?.baseVoice || sp.baseVoice;
            return {
              ...sp,
              voiceId: clone.voiceId,
              baseVoice: matchedBase,
              style: clone.stylePrompt || sp.style,
              pitchRegister: clone.pitchRegister || sp.pitchRegister,
              speed: clone.speed || sp.speed,
              voiceProfileId: clone.id,
            };
          }
          const preset = VOICE_PRESETS.find((v) => v.id === selectedPresetOrClone);
          if (preset) {
            return {
              ...sp,
              voiceId: preset.id,
              baseVoice: preset.baseVoice,
              style: preset.defaultStyle,
              voiceProfileId: undefined,
            };
          }
        }
        return { ...sp, ...updates };
      })
    );
  };

  const handleParseScreenplay = async (applyDirectly = false) => {
    if (!rawScreenplayText.trim()) return;
    setIsParsingScreenplay(true);
    try {
      const parsed = await parseScreenplayRemote(rawScreenplayText);
      setParsedPreview(parsed);
      if (applyDirectly && parsed.errors.length === 0 && parsed.dialogueLines.length > 0) {
        onSpeakerListChange(parsed.speakers);
        onDialogueLinesChange(parsed.dialogueLines);
        onSceneIdChange(parsed.sceneId);
        onSceneMetaChange({ mood: parsed.mood, ambience: parsed.ambience });
        onLanguageChange(parsed.detectedLanguage);
        setShowScreenplayImporter(false);
      }
    } finally {
      setIsParsingScreenplay(false);
    }
  };

  const handleDownloadTimelineJson = () => {
    if (!latestResult?.timelineManifest) return;
    const blob = new Blob([JSON.stringify(latestResult.timelineManifest, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${latestResult.sceneId || 'scene'}_timeline.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  const handleDownloadSubtitles = (
    format: SubtitleFormat,
    granularity: SubtitleGranularity = 'phrase'
  ) => {
    if (!latestResult?.wordTimings?.length) return;
    const subContent = generateSubtitles({
      wordTimings: latestResult.wordTimings,
      format,
      granularity,
      preset: 'rainbow_reels',
    });
    const blob = new Blob([subContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `svara-${latestResult.clipId || 'captions'}${granularity === 'word' ? '-words' : ''}.${format}`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      {(errorMessage || translateError) && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 p-4 rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/50 text-red-900 dark:text-red-200 text-sm"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
            <span>{errorMessage || translateError}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              onDismissError();
              setTranslateError(null);
            }}
            className="text-xs font-medium text-red-700 dark:text-red-300 hover:underline whitespace-nowrap shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div
          className="inline-flex items-center p-1 bg-slate-100 dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 self-start"
          role="tablist"
          aria-label="Synthesis mode"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'single'}
            onClick={() => onModeChange('single')}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-md text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] ${
              mode === 'single'
                ? 'bg-white dark:bg-slate-900 text-[#0F172A] dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
            }`}
          >
            <Volume2 className="w-4 h-4" />
            <span>Single Voice</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'multi'}
            onClick={() => onModeChange('multi')}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-md text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] ${
              mode === 'multi'
                ? 'bg-white dark:bg-slate-900 text-[#0F172A] dark:text-white shadow-xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
            }`}
          >
            <Users className="w-4 h-4" />
            <span>Multi-Speaker Dialogue</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
            Sample scripts:
          </span>
          {SAMPLE_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              onClick={() => handleApplyTemplate(tpl.id)}
              className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-[#0F172A] dark:hover:text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
            >
              {tpl.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left Script Workbench */}
        <div className="xl:col-span-8 space-y-4">
          <section
            aria-label="Script editor"
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl flex flex-col"
          >
            <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400 mr-0.5 whitespace-nowrap">
                  Tags:
                </span>
                {VOCAL_TAGS.map((item) => (
                  <button
                    key={item.tag}
                    type="button"
                    title={item.hint}
                    onClick={() => handleInsertTag(item.tag)}
                    className="px-1.5 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px] font-mono text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
                  >
                    {item.tag}
                  </button>
                ))}
                {mode === 'single' &&
                  EMOTION_CUES.map((item) => (
                    <button
                      key={item.tag}
                      type="button"
                      title={item.hint}
                      onClick={() => handleInsertTag(item.tag)}
                      className="inline-flex px-1.5 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-[11px] font-mono text-[#2563EB] dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
                    >
                      {item.tag}
                    </button>
                  ))}
                {mode === 'multi' &&
                  BACKCHANNEL_TAGS.map((item) => (
                    <button
                      key={item.tag}
                      type="button"
                      title={item.hint}
                      onClick={() => handleInsertTag(item.tag)}
                      className="px-1.5 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px] font-mono text-[#2563EB] dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
                    >
                      {item.label}
                    </button>
                  ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={onOpenPronunciationModal}
                  data-testid="open-pronunciation-modal"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-[#0F172A] dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
                >
                  <BookOpen className="w-3.5 h-3.5 text-[#2563EB]" />
                  <span>Pronunciation ({activePronunciationCount})</span>
                </button>

                {mode === 'multi' && (
                  <button
                    type="button"
                    data-testid="toggle-screenplay-importer"
                    onClick={() => setShowScreenplayImporter((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] ${
                      showScreenplayImporter
                        ? 'border-[#2563EB] bg-blue-50 dark:bg-blue-950/60 text-[#2563EB] dark:text-blue-400'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-[#0F172A] dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700'
                    }`}
                  >
                    <ClipboardPaste className="w-3.5 h-3.5 text-[#2563EB]" />
                    <span>{showScreenplayImporter ? 'Hide Screenplay Paste' : 'Paste Screenplay'}</span>
                  </button>
                )}

                {mode === 'single' && (
                  <div className="flex items-center gap-1">
                    <Languages className="w-3.5 h-3.5 text-slate-400 shrink-0 hidden sm:block" />
                    <button
                      type="button"
                      disabled={isTranslating || !text.trim()}
                      onClick={() => handleTranslateScript('hi')}
                      className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
                    >
                      {isTranslating ? 'Adapting...' : 'To Hindi'}
                    </button>
                    <button
                      type="button"
                      disabled={isTranslating || !text.trim()}
                      onClick={() => handleTranslateScript('en')}
                      className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
                    >
                      To English
                    </button>
                    <button
                      type="button"
                      disabled={isTranslating || !text.trim()}
                      onClick={() => handleTranslateScript('bilingual')}
                      className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]"
                    >
                      To Hinglish
                    </button>
                  </div>
                )}
              </div>
            </div>

            {mode === 'single' ? (
              <div className="p-5">
                <label htmlFor="studio-script-input" className="sr-only">
                  Speech script in English or Hindi
                </label>
                <textarea
                  id="studio-script-input"
                  ref={textareaRef}
                  value={text}
                  onChange={(e) => onTextChange(e.target.value)}
                  rows={7}
                  placeholder="Type or paste your script in English, हिन्दी (Hindi Devanagari), or Hinglish. Insert vocal tags like <breath> or emotion cues like [CURIOUS] or [AWE]..."
                  className="w-full resize-y min-h-[168px] text-[16px] leading-[1.7] text-[#0F172A] dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-transparent focus:outline-none"
                />
              </div>
            ) : (
              <div>
                {/* Paste-to-Parse Multi-Speech Screenplay Drawer */}
                {showScreenplayImporter && (
                  <div className="p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                          Paste Multi-Speech Screenplay (`SCENE:` / `PAUSE:` / `ACTION:` or `takeId — speaker (voice) — direction`)
                        </h3>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          Acting directions stay separated in delivery prompts and are never spoken aloud.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setRawScreenplayText(SAMPLE_THRILLER_SCREENPLAY);
                          setParsedPreview(null);
                        }}
                        className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                      >
                        Load Thriller Sample
                      </button>
                    </div>

                    <textarea
                      aria-label="Paste multi-character screenplay"
                      value={rawScreenplayText}
                      onChange={(e) => setRawScreenplayText(e.target.value)}
                      rows={8}
                      placeholder="Paste structured SCENE:/TAKE:/TEXT: blocks or shorthand takes like: p1_naina_1 — naina (meera) — trailing off..."
                      className="w-full resize-y rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-mono leading-relaxed text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                    />

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isParsingScreenplay || !rawScreenplayText.trim()}
                        onClick={() => void handleParseScreenplay(false)}
                        className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-[#0F172A] dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50"
                      >
                        {isParsingScreenplay ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5 text-[#2563EB]" />
                        )}
                        <span>Analyze Pacing &amp; Cast</span>
                      </button>
                      <button
                        type="button"
                        disabled={isParsingScreenplay || !rawScreenplayText.trim()}
                        onClick={() => void handleParseScreenplay(true)}
                        className="inline-flex items-center gap-1.5 px-3.5 h-8 rounded-lg bg-[#2563EB] text-white text-xs font-medium hover:bg-blue-700 disabled:bg-blue-400"
                      >
                        <span>Parse &amp; Apply to Cast + Timeline</span>
                      </button>
                    </div>

                    {parsedPreview && (
                      <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 space-y-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                          <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-semibold">
                            SCENE: {parsedPreview.sceneId}
                          </span>
                          <span>{parsedPreview.speakers.length} characters</span>
                          <span>·</span>
                          <span>{parsedPreview.dialogueCount} takes</span>
                          <span>·</span>
                          <span>{parsedPreview.pauseCount} pauses</span>
                          <span>·</span>
                          <span>{parsedPreview.actionCount} actions</span>
                          <span>·</span>
                          <span>
                            {parsedPreview.pacingReport.speakerChangesPerMinute} switches/min (avg{' '}
                            {parsedPreview.pacingReport.averageTurnDurationSec}s/turn)
                          </span>
                        </div>
                        {parsedPreview.errors.length > 0 && (
                          <div className="text-red-600 dark:text-red-400 space-y-0.5">
                            {parsedPreview.errors.map((err, i) => (
                              <p key={i}>Error: {err}</p>
                            ))}
                          </div>
                        )}
                        {parsedPreview.warnings.length > 0 && (
                          <div className="text-amber-700 dark:text-amber-300 space-y-0.5">
                            {parsedPreview.warnings.map((w, i) => (
                              <p key={i}>Warning: {w}</p>
                            ))}
                          </div>
                        )}
                        {parsedPreview.pacingReport.advisories.length > 0 && (
                          <div className="text-slate-500 dark:text-slate-400 space-y-0.5">
                            {parsedPreview.pacingReport.advisories.map((adv, i) => (
                              <p key={i}>Pacing note: {adv}</p>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Scene Metadata Bar */}
                <div className="px-5 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-950/20 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor="scene-id-input"
                      className="text-[11px] font-medium text-slate-500 dark:text-slate-400"
                    >
                      Scene ID
                    </label>
                    <input
                      id="scene-id-input"
                      type="text"
                      value={sceneId}
                      onChange={(e) => onSceneIdChange(e.target.value)}
                      className="h-7 w-36 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-mono text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                    />
                    {sceneMood && (
                      <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[11px] font-mono text-slate-600 dark:text-slate-300">
                        MOOD: {sceneMood}
                      </span>
                    )}
                    {sceneAmbience && (
                      <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[11px] font-mono text-slate-600 dark:text-slate-300">
                        AMBIENCE: {sceneAmbience}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {speakerList.length} characters ·{' '}
                    {dialogueLines.filter((l) => (l.type || 'dialogue') === 'dialogue').length} takes
                  </span>
                </div>

                <div className="divide-y divide-slate-200 dark:divide-slate-800">
                  {dialogueLines.map((line, index) => {
                    const rowType = line.type || 'dialogue';

                    if (rowType === 'pause') {
                      return (
                        <div
                          key={line.id}
                          className="px-5 py-2.5 bg-slate-50/70 dark:bg-slate-950/40 flex items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-2.5">
                            <span className="text-xs font-mono tabular-nums text-slate-400">
                              {String(index + 1).padStart(2, '0')}
                            </span>
                            <Clock className="w-3.5 h-3.5 text-[#2563EB]" />
                            <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                              PAUSE
                            </span>
                            <input
                              type="number"
                              min={0.2}
                              max={30}
                              step={0.1}
                              aria-label={`Pause seconds at row ${index + 1}`}
                              value={line.pauseSeconds ?? 1.5}
                              onChange={(e) =>
                                handleUpdateDialogueLine(line.id, {
                                  pauseSeconds: Math.max(0.2, Math.min(30, Number(e.target.value) || 0.5)),
                                })
                              }
                              className="w-20 h-7 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono tabular-nums text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                            />
                            <span className="text-xs text-slate-500 dark:text-slate-400">
                              sec digital silence (Scene Master only)
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={dialogueLines.length <= 1}
                            onClick={() => handleRemoveDialogueLine(line.id)}
                            aria-label={`Remove pause row ${index + 1}`}
                            className="p-1.5 rounded-md text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-30 transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      );
                    }

                    if (rowType === 'action') {
                      return (
                        <div
                          key={line.id}
                          className="px-5 py-2.5 bg-amber-50/40 dark:bg-amber-950/15 flex items-center justify-between gap-3"
                        >
                          <div className="flex items-center gap-2.5 flex-1 min-w-0">
                            <span className="text-xs font-mono tabular-nums text-slate-400">
                              {String(index + 1).padStart(2, '0')}
                            </span>
                            <Film className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                            <span className="text-xs font-semibold text-amber-800 dark:text-amber-300 shrink-0">
                              ACTION
                            </span>
                            <input
                              type="text"
                              aria-label={`Action cue at row ${index + 1}`}
                              value={line.actionText ?? ''}
                              onChange={(e) =>
                                handleUpdateDialogueLine(line.id, { actionText: e.target.value })
                              }
                              placeholder="Visual animation cue (preserved in manifest, never spoken)..."
                              className="flex-1 h-7 px-2.5 rounded border border-amber-200 dark:border-amber-900/60 bg-white dark:bg-slate-900 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={dialogueLines.length <= 1}
                            onClick={() => handleRemoveDialogueLine(line.id)}
                            aria-label={`Remove action row ${index + 1}`}
                            className="p-1.5 rounded-md text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-30 transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      );
                    }

                    const activeSpeaker =
                      speakerList.find((s) => (s.id || s.name) === line.speakerKey) ??
                      speakerList[0];

                    return (
                      <div key={line.id} className="px-5 py-3.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-mono tabular-nums text-slate-400">
                              {String(index + 1).padStart(2, '0')}
                            </span>
                            <input
                              type="text"
                              aria-label={`Take ID for row ${index + 1}`}
                              value={line.takeId ?? `take_${String(index + 1).padStart(2, '0')}`}
                              onChange={(e) =>
                                handleUpdateDialogueLine(line.id, { takeId: e.target.value })
                              }
                              title="Take ID for exported named WAV"
                              className="h-7 w-28 px-2 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px] font-mono text-[#2563EB] dark:text-blue-400 focus:outline-none focus:border-[#2563EB]"
                            />
                            <select
                              aria-label={`Speaker for row ${index + 1}`}
                              value={activeSpeaker?.id || activeSpeaker?.name || ''}
                              onChange={(e) =>
                                handleUpdateDialogueLine(line.id, { speakerKey: e.target.value })
                              }
                              className="h-7 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                            >
                              {speakerList.map((sp, spIdx) => {
                                const keyVal = sp.id || sp.name || String(spIdx);
                                return (
                                  <option key={keyVal} value={keyVal}>
                                    {sp.name} ({sp.baseVoice})
                                  </option>
                                );
                              })}
                            </select>
                            <input
                              type="text"
                              aria-label={`Acting direction for row ${index + 1}`}
                              value={line.direction ?? line.emotion ?? ''}
                              onChange={(e) =>
                                handleUpdateDialogueLine(line.id, {
                                  direction: e.target.value,
                                  emotion: e.target.value,
                                })
                              }
                              placeholder="Acting direction (style only, not spoken)"
                              className="h-7 w-56 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-600 dark:text-slate-300 placeholder:text-slate-400 focus:outline-none focus:border-[#2563EB]"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={dialogueLines.length <= 1}
                            onClick={() => handleRemoveDialogueLine(line.id)}
                            aria-label={`Remove dialogue line ${index + 1}`}
                            className="p-1.5 rounded-md text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-30 transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                        <textarea
                          aria-label={`Dialogue line ${index + 1} for ${activeSpeaker?.name || 'Speaker'}`}
                          value={line.text}
                          onFocus={() => setActiveLineId(line.id)}
                          onChange={(e) =>
                            handleUpdateDialogueLine(line.id, { text: e.target.value })
                          }
                          rows={2}
                          placeholder={`Write ${activeSpeaker?.name || 'Speaker'}'s spoken dialogue in English or हिन्दी...`}
                          className="w-full resize-y bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-md px-3 py-2 text-[15px] leading-relaxed text-[#0F172A] dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-[#2563EB]"
                        />
                      </div>
                    );
                  })}

                  <div className="px-5 py-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleAddDialogueLine('dialogue')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Dialogue Turn</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddDialogueLine('pause')}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap"
                    >
                      <Clock className="w-3.5 h-3.5 text-[#2563EB]" />
                      <span>Add Pause</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddDialogueLine('action')}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap"
                    >
                      <Film className="w-3.5 h-3.5 text-amber-600" />
                      <span>Add Action Cue</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4 bg-slate-50/50 dark:bg-slate-950/40 rounded-b-xl">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                <span>{stats.chars.toLocaleString()} chars</span>
                <span aria-hidden="true">·</span>
                <span>{stats.words.toLocaleString()} words</span>
                <span aria-hidden="true">·</span>
                <span>~{stats.estimatedSeconds}s est.</span>
                {mode === 'single' && stats.chars > 3500 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>Auto-chunked synthesis</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span>
                  Detected:{' '}
                  {detectedLang === 'hi'
                    ? 'Hindi (हिन्दी)'
                    : detectedLang === 'bilingual'
                      ? 'Bilingual (EN + HI)'
                      : 'English'}
                </span>
              </div>

              <button
                type="button"
                onClick={onGenerate}
                disabled={isGenerating}
                className="inline-flex items-center justify-center gap-2 px-5 h-10 rounded-lg bg-[#2563EB] text-white text-sm font-medium hover:bg-blue-700 disabled:bg-blue-400 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] focus-visible:ring-offset-2"
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Generating Audio...</span>
                  </>
                ) : (
                  <>
                    <span>Generate Speech</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </div>
          </section>

          {/* Interactive Waveform & Word-Timing Offset Inspector */}
          {(latestResult || activeTrack) &&
          ((activeTrack?.wordTimings?.length ?? latestResult?.wordTimings?.length ?? 0) > 0 ||
            (activeTrack?.waveformPeaks?.length ?? latestResult?.waveformPeaks?.length ?? 0) > 0) ? (
            <InteractiveWaveform
              title={activeTrack?.title}
              wordTimings={
                activeTrack?.wordTimings?.length
                  ? activeTrack.wordTimings
                  : latestResult?.wordTimings ?? []
              }
              waveformPeaks={
                activeTrack?.waveformPeaks?.length
                  ? activeTrack.waveformPeaks
                  : latestResult?.waveformPeaks
              }
              timingSource={activeTrack?.timingSource ?? latestResult?.timingSource}
              timingConfidence={activeTrack?.timingConfidence ?? latestResult?.timingConfidence}
              durationSec={
                playbackDuration > 0
                  ? playbackDuration
                  : activeTrack?.durationSec ||
                    (latestResult?.durationMs
                      ? latestResult.durationMs / 1000
                      : latestResult?.durationEstimateSec || 0)
              }
              currentTime={playbackCurrentTime}
              isPlaying={isPlaying}
              hasAudio={hasAudio}
              isDark={isDark}
              onTogglePlay={onTogglePlay}
              onSeek={onSeek}
            />
          ) : null}

          {/* Captions & Segment Timeline Panel (visible once a clip with wordTimings is generated) */}
          {latestResult && (latestResult.wordTimings?.length || latestResult.segments?.length) ? (
            <section
              aria-label="Captions and segment timeline"
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100">
                    Word Timings &amp; Subtitle Exports
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    {latestResult.wordTimings?.length || 0} aligned words ·{' '}
                    {latestResult.durationMs
                      ? `${(latestResult.durationMs / 1000).toFixed(2)}s`
                      : `${latestResult.durationEstimateSec}s`}
                    {latestResult.modelUsed ? ` · ${latestResult.modelUsed}` : ''}
                    {latestResult.appliedPronunciations?.length
                      ? ` · Pronunciations applied: ${latestResult.appliedPronunciations.join(', ')}`
                      : ''}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleDownloadSubtitles('ass', 'phrase')}
                    className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg bg-[#0F172A] dark:bg-[#2563EB] text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-700 transition-colors whitespace-nowrap"
                  >
                    <Captions className="w-3.5 h-3.5" />
                    <span>Rainbow Reels .ASS</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadSubtitles('srt', 'phrase')}
                    className="px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    .SRT
                  </button>
                  <button
                    type="button"
                    data-testid="studio-download-word-srt"
                    onClick={() => handleDownloadSubtitles('srt', 'word')}
                    className="px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    Word .SRT
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadSubtitles('vtt', 'phrase')}
                    className="px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    .VTT
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadSubtitles('json', 'phrase')}
                    className="px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    Word JSON
                  </button>
                </div>
              </div>

              {latestResult.segments &&
                latestResult.segments.length > 0 &&
                !(latestResult.takes && latestResult.takes.length > 0) && (
                <div className="border-t border-slate-100 dark:border-slate-800 pt-3 divide-y divide-slate-100 dark:divide-slate-800">
                  {latestResult.segments.map((seg) => {
                    const draftText = segmentEdits[seg.index] ?? seg.text;
                    const isRegening = regeneratingSegIdx === seg.index;
                    return (
                      <div
                        key={`${seg.clipId}-${seg.index}`}
                        className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                      >
                        <div className="flex-1 min-w-0 space-y-1">
                          <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            <span>#{seg.index + 1}</span>
                            {seg.emotion && (
                              <span className="text-[#2563EB] dark:text-blue-400">
                                [{seg.emotion}]
                              </span>
                            )}
                            <span>
                              {(seg.startMs / 1000).toFixed(2)}s–{(seg.endMs / 1000).toFixed(2)}s
                            </span>
                          </div>
                          <input
                            type="text"
                            aria-label={`Edit segment ${seg.index + 1}`}
                            value={draftText}
                            onChange={(e) =>
                              setSegmentEdits((prev) => ({
                                ...prev,
                                [seg.index]: e.target.value,
                              }))
                            }
                            className="w-full h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={isRegening || isGenerating}
                          onClick={() => onRegenerateSegment(seg.index, draftText)}
                          className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-[#0F172A] dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 self-end sm:self-center"
                        >
                          {isRegening ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5" />
                          )}
                          <span>{isRegening ? 'Regenerating...' : 'Regenerate Line'}</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {/* Multi-Speech Named Takes, Dual Masters & Timeline Manifest Drawer */}
          {latestResult && (latestResult.takes?.length || latestResult.sceneMaster) ? (
            <section
              aria-label="Multi-speech named takes and dual masters"
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100">
                    Scene Exports &amp; Named Takes ({latestResult.sceneId || 'scene_01'})
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Output mode: <span className="font-mono">{latestResult.outputMode || 'both'}</span>
                    {latestResult.pacingReport
                      ? ` · ${latestResult.pacingReport.speakerChangesPerMinute} switches/min · ${latestResult.pacingReport.pauseCount} pauses`
                      : ''}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {latestResult.sceneMaster && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          onPlayUrlTrack({
                            id: latestResult.sceneMaster!.clipId,
                            title: `${latestResult.sceneId || 'Scene'} — Scene Master (with pauses)`,
                            subtitle: `${(latestResult.sceneMaster!.durationMs / 1000).toFixed(2)}s · Scene Master`,
                            audioUrl: latestResult.sceneMaster!.audioUrl,
                            downloadUrl: latestResult.sceneMaster!.downloadUrl,
                            durationMs: latestResult.sceneMaster!.durationMs,
                            wordTimings: latestResult.wordTimings,
                          })
                        }
                        className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-lg bg-[#2563EB] text-white text-xs font-medium hover:bg-blue-700"
                      >
                        <Play className="w-3 h-3" />
                        <span>
                          Scene Master ({(latestResult.sceneMaster.durationMs / 1000).toFixed(1)}s)
                        </span>
                      </button>
                      <a
                        href={latestResult.sceneMaster.downloadUrl}
                        download={`${latestResult.sceneId || 'scene'}_scene_master.wav`}
                        className="inline-flex items-center gap-1 px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Download className="w-3 h-3" />
                        <span>.WAV</span>
                      </a>
                    </>
                  )}

                  {latestResult.dialogueMaster && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          onPlayUrlTrack({
                            id: latestResult.dialogueMaster!.clipId,
                            title: `${latestResult.sceneId || 'Scene'} — Dialogue Master (speech only)`,
                            subtitle: `${(latestResult.dialogueMaster!.durationMs / 1000).toFixed(2)}s · Dialogue Master`,
                            audioUrl: latestResult.dialogueMaster!.audioUrl,
                            downloadUrl: latestResult.dialogueMaster!.downloadUrl,
                            durationMs: latestResult.dialogueMaster!.durationMs,
                          })
                        }
                        className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-[#0F172A] dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700"
                      >
                        <Play className="w-3 h-3" />
                        <span>
                          Dialogue Master ({(latestResult.dialogueMaster.durationMs / 1000).toFixed(1)}s)
                        </span>
                      </button>
                      <a
                        href={latestResult.dialogueMaster.downloadUrl}
                        download={`${latestResult.sceneId || 'scene'}_dialogue_master.wav`}
                        className="inline-flex items-center gap-1 px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Download className="w-3 h-3" />
                        <span>.WAV</span>
                      </a>
                    </>
                  )}

                  {latestResult.timelineManifest && (
                    <button
                      type="button"
                      onClick={handleDownloadTimelineJson}
                      className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      <FileJson className="w-3.5 h-3.5 text-[#2563EB]" />
                      <span>Timeline JSON</span>
                    </button>
                  )}
                </div>
              </div>

              {latestResult.pacingReport?.advisories &&
                latestResult.pacingReport.advisories.length > 0 && (
                  <div className="rounded-lg bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 space-y-0.5">
                    {latestResult.pacingReport.advisories.map((adv, idx) => (
                      <p key={idx}>• {adv}</p>
                    ))}
                  </div>
                )}

              {latestResult.takes && latestResult.takes.length > 0 && (
                <div className="border-t border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
                  {latestResult.takes.map((tk) => {
                    const draft = takeEdits[tk.takeId] || {};
                    const nextText = draft.text ?? tk.text;
                    const nextDirection = draft.direction ?? tk.direction ?? '';
                    const isRegening = regeneratingTakeId === tk.takeId;

                    return (
                      <div key={tk.takeId} className="py-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 font-mono font-semibold text-[#2563EB] dark:text-blue-400">
                              {tk.takeId} · v{tk.takeVersion}
                            </span>
                            <span className="font-semibold text-[#0F172A] dark:text-slate-100">
                              {tk.speakerName}
                            </span>
                            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                              {(tk.timelineStartMs / 1000).toFixed(2)}s · {(tk.durationMs / 1000).toFixed(2)}s
                            </span>
                            <span
                              title={tk.consistencyWarning || 'Voice profile verified'}
                              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium ${
                                tk.status === 'complete'
                                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              <span>{tk.status}</span>
                            </span>
                            <span className="text-[11px] font-mono text-slate-400">
                              {tk.fileName}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                onPlayUrlTrack({
                                  id: tk.clipId,
                                  title: `${tk.takeId} (${tk.speakerName})`,
                                  subtitle: `${tk.fileName} · ${tk.modelUsed}`,
                                  audioUrl: tk.audioUrl,
                                  downloadUrl: tk.downloadUrl,
                                  durationMs: tk.durationMs,
                                  wordTimings: tk.wordTimings,
                                })
                              }
                              className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700"
                            >
                              <Play className="w-3 h-3" />
                              <span>Play</span>
                            </button>
                            <a
                              href={tk.downloadUrl}
                              download={tk.fileName}
                              className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                            >
                              <Download className="w-3 h-3" />
                              <span>{tk.fileName}</span>
                            </a>
                            <button
                              type="button"
                              disabled={isRegening || isGenerating}
                              onClick={() =>
                                onRegenerateTake({
                                  takeId: tk.takeId,
                                  text: nextText,
                                  direction: nextDirection || undefined,
                                })
                              }
                              className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md bg-[#0F172A] dark:bg-[#2563EB] text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-700 disabled:opacity-50"
                            >
                              {isRegening ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <RefreshCw className="w-3 h-3" />
                              )}
                              <span>{isRegening ? 'Re-taking...' : 'Re-take'}</span>
                            </button>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          <input
                            type="text"
                            aria-label={`Direction for take ${tk.takeId}`}
                            value={nextDirection}
                            onChange={(e) =>
                              setTakeEdits((prev) => ({
                                ...prev,
                                [tk.takeId]: { ...prev[tk.takeId], direction: e.target.value },
                              }))
                            }
                            placeholder="Acting direction (style only)"
                            className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-600 dark:text-slate-300 focus:outline-none focus:border-[#2563EB]"
                          />
                          <input
                            type="text"
                            aria-label={`Dialogue text for take ${tk.takeId}`}
                            value={nextText}
                            onChange={(e) =>
                              setTakeEdits((prev) => ({
                                ...prev,
                                [tk.takeId]: { ...prev[tk.takeId], text: e.target.value },
                              }))
                            }
                            className="sm:col-span-2 h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                          />
                        </div>

                        {tk.previousVersions && tk.previousVersions.length > 0 && (
                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                            <span>Previous takes:</span>
                            {tk.previousVersions.map((pv) => (
                              <button
                                key={`${tk.takeId}-v${pv.version}`}
                                type="button"
                                onClick={() =>
                                  onPlayUrlTrack({
                                    id: pv.clipId,
                                    title: `${tk.takeId} v${pv.version} (Archived)`,
                                    subtitle: `${(pv.durationMs / 1000).toFixed(2)}s · ${pv.modelUsed}`,
                                    audioUrl: pv.audioUrl,
                                    downloadUrl: pv.downloadUrl,
                                    durationMs: pv.durationMs,
                                  })
                                }
                                className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 font-mono"
                              >
                                Play v{pv.version} ({(pv.durationMs / 1000).toFixed(1)}s)
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}
        </div>

        {/* Right Voice & Delivery Inspector */}
        <aside
          aria-label="Voice and delivery settings"
          className="xl:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3.5"
        >
          {/* Saved Voice Presets Bar */}
          <div className="pb-3 border-b border-slate-200 dark:border-slate-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="saved-preset-select"
                className="text-xs font-medium text-slate-600 dark:text-slate-400"
              >
                Saved Voice Presets
              </label>
              <button
                type="button"
                onClick={() => setShowPresetForm((prev) => !prev)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline whitespace-nowrap"
              >
                <BookmarkPlus className="w-3.5 h-3.5" />
                <span>{showPresetForm ? 'Cancel' : 'Save Current'}</span>
              </button>
            </div>
            <select
              id="saved-preset-select"
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) onApplySavedPreset(e.target.value);
              }}
              className="w-full h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
            >
              <option value="">Load a creator preset...</option>
              {savedPresets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>

            {showPresetForm && (
              <div className="flex items-center gap-1.5 pt-1">
                <input
                  type="text"
                  aria-label="New voice preset name"
                  value={newPresetName}
                  onChange={(e) => setNewPresetName(e.target.value)}
                  placeholder="Preset name (e.g. Science Reel)"
                  className="flex-1 h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                />
                <button
                  type="button"
                  onClick={async () => {
                    if (!newPresetName.trim()) return;
                    await onSaveCurrentPreset(newPresetName.trim());
                    setNewPresetName('');
                    setShowPresetForm(false);
                  }}
                  className="px-3 h-8 rounded-md bg-[#2563EB] text-white text-xs font-medium hover:bg-blue-700 whitespace-nowrap"
                >
                  Save
                </button>
              </div>
            )}
          </div>

          {mode === 'single' ? (
            <>
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100">
                    Voice Configuration
                  </h2>
                  <button
                    type="button"
                    onClick={onOpenVoiceLibrary}
                    className="text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline whitespace-nowrap"
                  >
                    Browse All ({VOICE_PRESETS.length})
                  </button>
                </div>

                <div
                  className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg"
                  role="group"
                  aria-label="Voice source mode"
                >
                  <button
                    type="button"
                    onClick={() => onVoiceDesignModeChange('prebuilt')}
                    className={`py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      voiceDesignMode === 'prebuilt'
                        ? 'bg-white dark:bg-slate-900 text-[#0F172A] dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-white'
                    }`}
                  >
                    Prebuilt Persona
                  </button>
                  <button
                    type="button"
                    onClick={() => onVoiceDesignModeChange('custom')}
                    className={`inline-flex items-center justify-center gap-1.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      voiceDesignMode === 'custom'
                        ? 'bg-white dark:bg-slate-900 text-[#0F172A] dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-white'
                    }`}
                  >
                    <Wand2 className="w-3.5 h-3.5" />
                    <span>Custom Design</span>
                  </button>
                </div>

                {voiceDesignMode === 'prebuilt' ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-3 pt-0.5">
                      <VoiceAvatar
                        src={selectedVoice.portraitUrl}
                        name={selectedVoice.name}
                        sizeClass="w-10 h-10"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 truncate">
                          {selectedVoice.name} · {selectedVoice.roleTitle}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          {selectedVoice.language} · {selectedVoice.accent}
                        </p>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="voice-preset-select"
                        className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Select Persona
                      </label>
                      <select
                        id="voice-preset-select"
                        value={selectedVoice.id}
                        onChange={(e) => onSelectVoiceById(e.target.value)}
                        className="w-full h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                      >
                        {VOICE_PRESETS.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name} — {v.roleTitle} ({v.language})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <label
                      htmlFor="custom-voice-prompt"
                      className="block text-xs font-medium text-slate-600 dark:text-slate-400"
                    >
                      Describe Custom Voice Persona
                    </label>
                    <textarea
                      id="custom-voice-prompt"
                      value={customVoiceDescription}
                      onChange={(e) => onCustomVoiceDescriptionChange(e.target.value)}
                      rows={3}
                      placeholder="e.g., A deep, curious Hindi science documentary narrator with crisp pacing..."
                      className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-[#0F172A] dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-[#2563EB]"
                    />
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Paired with base timbre{' '}
                      <span className="font-medium text-slate-700 dark:text-slate-200">
                        {selectedVoice.baseVoice}
                      </span>
                      .
                    </p>
                  </div>
                )}
              </div>

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
                <label
                  htmlFor="delivery-style-input"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400"
                >
                  Delivery &amp; Tone Direction
                </label>
                <input
                  id="delivery-style-input"
                  type="text"
                  value={stylePrompt}
                  onChange={(e) => onStylePromptChange(e.target.value)}
                  placeholder="Smooth and unhurried, clear pronunciation..."
                  className="w-full h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-[#0F172A] dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-[#2563EB]"
                />
                <div className="flex flex-wrap gap-1.5">
                  {TONE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => onStylePromptChange(preset)}
                      className={`px-2 py-1 rounded-md border text-[11px] transition-colors whitespace-nowrap ${
                        stylePrompt === preset
                          ? 'border-[#2563EB] bg-blue-50 dark:bg-blue-950/60 text-[#2563EB] dark:text-blue-400 font-medium'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100">
                  Scene Cast ({speakerList.length}/12)
                </h2>
                <button
                  type="button"
                  disabled={speakerList.length >= 12}
                  onClick={handleAddCastCharacter}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 whitespace-nowrap"
                >
                  <Plus className="w-3 h-3" />
                  <span>Add Character</span>
                </button>
              </div>

              <div className="space-y-3 max-h-[380px] overflow-y-auto pr-1">
                {speakerList.map((sp, idx) => {
                  const selectVal = sp.voiceProfileId || sp.voiceId;
                  return (
                    <div
                      key={`${sp.id || idx}-${idx}`}
                      className="pt-3 border-t border-slate-100 dark:border-slate-800 first:border-t-0 first:pt-0 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                          Character #{idx + 1}
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                            Base: {sp.baseVoice}
                          </span>
                          {speakerList.length > 2 && (
                            <button
                              type="button"
                              onClick={() => handleRemoveCastCharacter(idx)}
                              aria-label={`Remove character ${sp.name}`}
                              className="p-1 rounded text-slate-400 hover:text-red-600 dark:hover:text-red-400"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label
                            htmlFor={`speaker-${idx}-name`}
                            className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1"
                          >
                            Name
                          </label>
                          <input
                            id={`speaker-${idx}-name`}
                            type="text"
                            value={sp.name}
                            onChange={(e) =>
                              handleUpdateCastMember(idx, { name: e.target.value })
                            }
                            className="w-full h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                          />
                        </div>
                        <div>
                          <label
                            htmlFor={`speaker-${idx}-voice`}
                            className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1"
                          >
                            Persona / Clone
                          </label>
                          <select
                            id={`speaker-${idx}-voice`}
                            value={selectVal}
                            onChange={(e) => handleUpdateCastMember(idx, {}, e.target.value)}
                            className="w-full h-8 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                          >
                            <optgroup label="Prebuilt Personas">
                              {VOICE_PRESETS.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.name} ({v.language})
                                </option>
                              ))}
                            </optgroup>
                            {savedPresets.length > 0 && (
                              <optgroup label="Saved & Cloned Voices">
                                {savedPresets.map((cp) => (
                                  <option key={cp.id} value={cp.id}>
                                    {cp.name}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>
                        </div>
                      </div>
                      <div>
                        <label
                          htmlFor={`speaker-${idx}-style`}
                          className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1"
                        >
                          Locked Character Style
                        </label>
                        <input
                          id={`speaker-${idx}-style`}
                          type="text"
                          value={sp.style}
                          onChange={(e) =>
                            handleUpdateCastMember(idx, { style: e.target.value })
                          }
                          className="w-full h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Multi-Speech Export Mode & Voice Consistency Guard */}
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                <div>
                  <label
                    htmlFor="multi-output-mode-select"
                    className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                  >
                    Multi-Speech Output Mode
                  </label>
                  <select
                    id="multi-output-mode-select"
                    value={outputMode}
                    onChange={(e) => onOutputModeChange(e.target.value as MultiSpeechOutputMode)}
                    className="w-full h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                  >
                    <option value="both">Both Masters + Named WAVs (Recommended)</option>
                    <option value="single_wav">Single Stitched Masters Only</option>
                    <option value="multi_named_wavs">Individual Named Take WAVs Focus</option>
                  </select>
                </div>

                <label className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={strictVoiceConsistency}
                    onChange={(e) => onStrictVoiceConsistencyChange(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-700 accent-[#2563EB]"
                  />
                  <span className="inline-flex items-center gap-1">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
                    <span>Strict voice consistency (abort on provider drift)</span>
                  </span>
                </label>
              </div>
            </div>
          )}

          {/* Tone & Speed Controls */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div className="grid grid-cols-1 gap-2.5">
              <div>
                <span className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Vocal Register
                </span>
                <div
                  className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg"
                  role="group"
                  aria-label="Vocal pitch register"
                >
                  {(['deep', 'balanced', 'bright'] as const).map((reg) => (
                    <button
                      key={reg}
                      type="button"
                      onClick={() => onPitchRegisterChange(reg)}
                      className={`py-1.5 px-2 text-xs font-medium rounded-md capitalize transition-colors ${
                        pitchRegister === reg
                          ? 'bg-white dark:bg-slate-900 text-[#0F172A] dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-white'
                      }`}
                    >
                      {reg}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <span className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Expressiveness
                </span>
                <div
                  className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg"
                  role="group"
                  aria-label="Emotion intensity"
                >
                  {(['subtle', 'natural', 'dramatic'] as const).map((emo) => (
                    <button
                      key={emo}
                      type="button"
                      onClick={() => onEmotionIntensityChange(emo)}
                      className={`py-1.5 px-2 text-xs font-medium rounded-md capitalize transition-colors ${
                        emotionIntensity === emo
                          ? 'bg-white dark:bg-slate-900 text-[#0F172A] dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-white'
                      }`}
                    >
                      {emo}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label
                  htmlFor="speech-speed-slider"
                  className="text-xs font-medium text-slate-600 dark:text-slate-400"
                >
                  Speech Speed
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-mono tabular-nums font-medium text-[#0F172A] dark:text-slate-100">
                    {speed.toFixed(2)}x
                  </span>
                  {speed !== 1.0 && (
                    <button
                      type="button"
                      onClick={() => onSpeedChange(1.0)}
                      className="text-[11px] text-[#2563EB] dark:text-blue-400 hover:underline"
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>
              <input
                id="speech-speed-slider"
                type="range"
                min={0.7}
                max={1.4}
                step={0.05}
                value={speed}
                onChange={(e) => onSpeedChange(Number(e.target.value))}
                className="w-full accent-[#2563EB] cursor-pointer"
              />
              <div className="flex justify-between text-[10px] font-mono tabular-nums text-slate-400">
                <span>0.70x Slow</span>
                <span>1.00x</span>
                <span>1.40x Fast</span>
              </div>
            </div>

            <div>
              <span className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Language Pronunciation Target
              </span>
              <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
                {(
                  [
                    { id: 'en', label: 'English' },
                    { id: 'hi', label: 'हिन्दी (Hindi)' },
                    { id: 'bilingual', label: 'Bilingual' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onLanguageChange(item.id)}
                    className={`py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      language === item.id
                        ? 'bg-white dark:bg-slate-900 text-[#0F172A] dark:text-white shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-white'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {/* WAV Mastering & Export Settings */}
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  WAV Mastering &amp; Timing
                </span>
                <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {(sampleRate / 1000).toFixed(sampleRate === 44100 ? 1 : 0)} kHz ·{' '}
                  {channels === 2 ? 'Stereo' : 'Mono'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label
                    htmlFor="wav-samplerate-select"
                    className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Sample Rate
                  </label>
                  <select
                    id="wav-samplerate-select"
                    value={sampleRate}
                    onChange={(e) => onSampleRateChange(Number(e.target.value) as SampleRateHz)}
                    className="w-full h-8 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                  >
                    <option value={48000}>48 kHz (Video Default)</option>
                    <option value={44100}>44.1 kHz (CD/Audio)</option>
                    <option value={24000}>24 kHz (Native Fast)</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="wav-channels-select"
                    className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Channels
                  </label>
                  <select
                    id="wav-channels-select"
                    value={channels}
                    onChange={(e) => onChannelsChange(Number(e.target.value) as ChannelCount)}
                    className="w-full h-8 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                  >
                    <option value={1}>Mono (1ch)</option>
                    <option value={2}>Stereo (2ch)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label
                    htmlFor="mastering-preset-select"
                    className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Mastering Preset
                  </label>
                  <select
                    id="mastering-preset-select"
                    value={masteringPreset}
                    onChange={(e) => onMasteringPresetChange(e.target.value as MasteringPreset)}
                    className="w-full h-8 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                  >
                    <option value="none">Clean Studio</option>
                    <option value="instagram_reel">Instagram Reel</option>
                    <option value="youtube_narration">YouTube Narration</option>
                    <option value="podcast">Podcast Warmth</option>
                    <option value="audiobook">Audiobook</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="target-duration-input"
                    className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1"
                  >
                    Target Duration (sec)
                  </label>
                  <input
                    id="target-duration-input"
                    type="number"
                    min={1}
                    max={1800}
                    step={0.5}
                    value={targetDurationSec}
                    onChange={(e) => onTargetDurationSecChange(e.target.value)}
                    placeholder="Auto"
                    className="w-full h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-mono tabular-nums text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={normalizeAudio}
                    onChange={(e) => onNormalizeAudioChange(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 accent-[#2563EB]"
                  />
                  <span>Normalize &amp; trim silence</span>
                </label>

                <select
                  id="engine-tier-select"
                  aria-label="Synthesis Engine"
                  value={engineTier}
                  onChange={(e) => onEngineTierChange(e.target.value as EngineTier)}
                  className="h-7 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-[11px] text-[#0F172A] dark:text-slate-100 focus:outline-none focus:border-[#2563EB]"
                >
                  <option value="standard">Auto (Gemini + Free Neural Fallback)</option>
                  <option value="expressive">Expressive (Auto Fallback)</option>
                  <option value="keyless">Free Neural Unlimited (No API Key)</option>
                  <option value="webspeech">Browser OS Voices (Offline)</option>
                </select>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
