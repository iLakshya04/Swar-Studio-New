import { VOICE_PRESETS } from '../data/voices';
import type {
  CharacterVoiceProfile,
  DialogueLine,
  DialoguePacingReport,
  LanguageMode,
  SpeakerConfig,
  VoicePreset,
} from '../types';
import { countWordsAndChars, detectScriptLanguage } from './speechLogic';

export interface ParsedScreenplayResult {
  sceneId: string;
  mood?: string;
  ambience?: string;
  detectedLanguage: LanguageMode;
  speakers: SpeakerConfig[];
  voiceProfiles: CharacterVoiceProfile[];
  dialogueLines: DialogueLine[];
  dialogueCount: number;
  pauseCount: number;
  actionCount: number;
  warnings: string[];
  errors: string[];
  pacingReport: DialoguePacingReport;
}

const DEFAULT_FALLBACK_ORDER = ['meera', 'aarav', 'vikram', 'ananya', 'ethan', 'clara'];

function resolveVoicePresetHint(
  voiceHint: string | undefined,
  speakerIndex: number
): { preset: VoicePreset; matchedExact: boolean } {
  if (voiceHint && voiceHint.trim()) {
    const q = voiceHint.trim().toLowerCase();
    const found = VOICE_PRESETS.find(
      (v) => v.id.toLowerCase() === q || v.name.toLowerCase() === q
    );
    if (found) return { preset: found, matchedExact: true };
    const partial = VOICE_PRESETS.find(
      (v) =>
        v.name.toLowerCase().includes(q) ||
        v.roleTitle.toLowerCase().includes(q) ||
        v.baseVoice.toLowerCase() === q
    );
    if (partial) return { preset: partial, matchedExact: true };
  }
  const fallbackId = DEFAULT_FALLBACK_ORDER[speakerIndex % DEFAULT_FALLBACK_ORDER.length];
  const preset = VOICE_PRESETS.find((v) => v.id === fallbackId) ?? VOICE_PRESETS[0];
  return { preset, matchedExact: false };
}

function normalizeCharacterKey(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'speaker'
  );
}

function sanitizeTakeId(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || `take_${String(fallbackIndex).padStart(2, '0')}`;
}

function titleCaseName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Speaker';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Advisory pacing analyzer for multi-speaker dialogue & scene scripts.
 * Never alters or rewrites the script automatically.
 */
export function analyzeDialoguePacing(
  lines: DialogueLine[],
  speakers: SpeakerConfig[] = []
): DialoguePacingReport {
  const speechTurns = lines.filter((l) => (l.type || 'dialogue') === 'dialogue' && l.text.trim());
  const pauses = lines.filter((l) => l.type === 'pause');
  const actions = lines.filter((l) => l.type === 'action');

  if (speechTurns.length === 0) {
    return {
      totalTurns: 0,
      uniqueSpeakers: 0,
      estimatedDurationSec: 0,
      speakerChangesPerMinute: 0,
      averageTurnDurationSec: 0,
      shortTurnCount: 0,
      extendedMonologueCount: 0,
      pauseCount: pauses.length,
      actionCount: actions.length,
      advisories: [],
    };
  }

  let totalSpeechSec = 0;
  let shortTurnCount = 0;
  let extendedMonologueCount = 0;
  let speakerSwitches = 0;
  let prevSpeaker: string | null = null;
  const uniqueSpeakerSet = new Set<string>();

  for (const turn of speechTurns) {
    uniqueSpeakerSet.add(turn.speakerKey);
    if (prevSpeaker !== null && prevSpeaker !== turn.speakerKey) {
      speakerSwitches += 1;
    }
    prevSpeaker = turn.speakerKey;

    const { words, estimatedSeconds } = countWordsAndChars(turn.text);
    const turnSec = Math.max(0.8, estimatedSeconds);
    totalSpeechSec += turnSec;

    if (words <= 8) shortTurnCount += 1;
    if (words >= 45) extendedMonologueCount += 1;
  }

  const pauseTotalSec = pauses.reduce((acc, p) => acc + Math.max(0.2, p.pauseSeconds || 1.0), 0);
  const estimatedDurationSec = Number((totalSpeechSec + pauseTotalSec).toFixed(1));
  const durationMinutes = Math.max(0.15, estimatedDurationSec / 60);
  const speakerChangesPerMinute = Number((speakerSwitches / durationMinutes).toFixed(1));
  const averageTurnDurationSec = Number((totalSpeechSec / speechTurns.length).toFixed(1));

  const advisories: string[] = [];
  if (speakerChangesPerMinute > 16 && speechTurns.length >= 6) {
    advisories.push(
      `Rapid speaker switching (${speakerChangesPerMinute}/min). Consider merging adjacent beats or adding explicit PAUSE: 1.5 reaction beats.`
    );
  }
  if (shortTurnCount >= Math.max(4, Math.ceil(speechTurns.length * 0.55))) {
    advisories.push(
      `${shortTurnCount} of ${speechTurns.length} dialogue turns are brief (<8 words). Grouping closely connected beats improves dramatic continuity.`
    );
  }
  if (pauses.length === 0 && speechTurns.length >= 6) {
    advisories.push(
      'No silent reaction PAUSE cues found. Adding PAUSE: 1.5–2.0 intervals gives animated scenes breathing room.'
    );
  }
  if (extendedMonologueCount > 0) {
    advisories.push(
      `${extendedMonologueCount} extended monologue turn(s) (>=45 words) detected — ideal for uninterrupted single-take pacing.`
    );
  }

  return {
    totalTurns: speechTurns.length,
    uniqueSpeakers: Math.max(uniqueSpeakerSet.size, speakers.length > 0 ? uniqueSpeakerSet.size : 0),
    estimatedDurationSec,
    speakerChangesPerMinute,
    averageTurnDurationSec,
    shortTurnCount,
    extendedMonologueCount,
    pauseCount: pauses.length,
    actionCount: actions.length,
    advisories,
  };
}

const SHORTHAND_HEADER_REGEX =
  /^([a-zA-Z0-9][a-zA-Z0-9_-]{1,48})\s*(?:—|–|--)\s*([^(\n—–]+?)(?:\s*\(([^)\n]+)\))?(?:\s*(?:—|–|--)\s*(.+))?$/;

/**
 * Parses both:
 * 1) Structured screenplay blocks: SCENE / MOOD / AMBIENCE / TAKE / CHARACTER / VOICE / EMOTION / TEXT / PAUSE / ACTION
 * 2) Shorthand take headers: `p1_naina_1 — naina (meera) — trailing off at the end` followed by dialogue text
 */
export function parseScreenplayScript(rawInput: string): ParsedScreenplayResult {
  const lines = rawInput.replace(/\r\n/g, '\n').split('\n');
  let sceneId = 'scene_01';
  let mood: string | undefined;
  let ambience: string | undefined;

  const warnings: string[] = [];
  const errors: string[] = [];
  const parsedLines: DialogueLine[] = [];
  const speakerRegistry = new Map<string, SpeakerConfig>();
  const seenTakeIds = new Set<string>();

  const registerSpeaker = (
    charRaw: string,
    voiceHintRaw?: string
  ): SpeakerConfig => {
    const key = normalizeCharacterKey(charRaw);
    const existing = speakerRegistry.get(key);
    if (existing) {
      if (voiceHintRaw && !existing.voiceId) {
        const resolved = resolveVoicePresetHint(voiceHintRaw, speakerRegistry.size);
        existing.voiceId = resolved.preset.id;
        existing.baseVoice = resolved.preset.baseVoice;
      }
      return existing;
    }

    const { preset, matchedExact } = resolveVoicePresetHint(
      voiceHintRaw,
      speakerRegistry.size
    );
    if (voiceHintRaw && !matchedExact) {
      warnings.push(
        `Unknown voice preset '${voiceHintRaw.trim()}' for character '${charRaw.trim()}'; mapped to '${preset.name}'.`
      );
    }

    const displayName = titleCaseName(charRaw);
    const sp: SpeakerConfig = {
      id: key,
      voiceProfileId: `vp_${key}_${preset.id}`,
      name: displayName,
      voiceId: preset.id,
      baseVoice: preset.baseVoice,
      style: preset.defaultStyle,
      pitchRegister: 'balanced',
      speed: 1.0,
    };
    speakerRegistry.set(key, sp);
    return sp;
  };

  interface PendingTake {
    takeId: string;
    character?: string;
    voiceHint?: string;
    direction?: string;
    textParts: string[];
    inTextBlock?: boolean;
  }

  let currentTake: PendingTake | null = null;

  const flushTake = () => {
    if (!currentTake) return;
    const text = currentTake.textParts.join(' ').replace(/\s+/g, ' ').trim();
    const charName = currentTake.character?.trim() || 'Narrator';
    const sp = registerSpeaker(charName, currentTake.voiceHint);
    const takeId = sanitizeTakeId(currentTake.takeId, parsedLines.length + 1);

    if (seenTakeIds.has(takeId)) {
      errors.push(`Duplicate takeId '${takeId}' detected.`);
    }
    seenTakeIds.add(takeId);

    if (!text) {
      warnings.push(`Take '${takeId}' has empty dialogue text and was skipped.`);
      currentTake = null;
      return;
    }

    parsedLines.push({
      id: `line-${parsedLines.length + 1}-${takeId}`,
      type: 'dialogue',
      takeId,
      speakerKey: sp.id!,
      text,
      emotion: currentTake.direction || undefined,
      direction: currentTake.direction || undefined,
    });
    currentTake = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      if (currentTake && currentTake.textParts.length > 0 && !currentTake.inTextBlock) {
        // Blank line closes shorthand take cleanly once dialogue was captured
        flushTake();
      }
      continue;
    }

    // Structured screenplay directives
    const sceneMatch = trimmed.match(/^SCENE\s*:\s*(.+)$/i);
    if (sceneMatch) {
      flushTake();
      sceneId = sanitizeTakeId(sceneMatch[1], 1).toLowerCase();
      continue;
    }

    const moodMatch = trimmed.match(/^MOOD\s*:\s*(.+)$/i);
    if (moodMatch) {
      mood = moodMatch[1].trim();
      continue;
    }

    const ambienceMatch = trimmed.match(/^AMBIENCE\s*:\s*(.+)$/i);
    if (ambienceMatch) {
      ambience = ambienceMatch[1].trim();
      continue;
    }

    const pauseMatch = trimmed.match(/^(?:PAUSE|SILENCE)\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:s|sec|seconds)?$/i);
    if (pauseMatch) {
      flushTake();
      const pauseSec = Math.max(0.2, Math.min(30, Number(pauseMatch[1]) || 1.0));
      parsedLines.push({
        id: `pause-${parsedLines.length + 1}`,
        type: 'pause',
        speakerKey: 'pause',
        text: '',
        pauseSeconds: pauseSec,
      });
      continue;
    }

    const actionMatch = trimmed.match(/^ACTION\s*:\s*(.+)$/i);
    if (actionMatch) {
      flushTake();
      parsedLines.push({
        id: `action-${parsedLines.length + 1}`,
        type: 'action',
        speakerKey: 'action',
        text: '',
        actionText: actionMatch[1].trim(),
      });
      continue;
    }

    const takeKeyMatch = trimmed.match(/^TAKE\s*:\s*(.+)$/i);
    if (takeKeyMatch) {
      flushTake();
      currentTake = {
        takeId: takeKeyMatch[1].trim(),
        textParts: [],
      };
      continue;
    }

    const charKeyMatch = trimmed.match(/^CHARACTER\s*:\s*(.+)$/i);
    if (charKeyMatch) {
      if (!currentTake) {
        currentTake = {
          takeId: `take_${parsedLines.length + 1}`,
          textParts: [],
        };
      }
      const parenMatch = charKeyMatch[1].trim().match(/^(.+?)\s*\(([^)]+)\)$/);
      if (parenMatch) {
        currentTake.character = parenMatch[1].trim();
        currentTake.voiceHint = parenMatch[2].trim();
      } else {
        currentTake.character = charKeyMatch[1].trim();
      }
      continue;
    }

    const voiceKeyMatch = trimmed.match(/^VOICE\s*:\s*(.+)$/i);
    if (voiceKeyMatch) {
      if (currentTake) currentTake.voiceHint = voiceKeyMatch[1].trim();
      continue;
    }

    const emotionKeyMatch = trimmed.match(/^(?:EMOTION|DIRECTION|NOTE)\s*:\s*(.+)$/i);
    if (emotionKeyMatch) {
      if (currentTake) currentTake.direction = emotionKeyMatch[1].trim();
      continue;
    }

    const textKeyMatch = trimmed.match(/^TEXT\s*:\s*(.*)$/i);
    if (textKeyMatch) {
      if (!currentTake) {
        currentTake = {
          takeId: `take_${parsedLines.length + 1}`,
          textParts: [],
        };
      }
      currentTake.inTextBlock = true;
      if (textKeyMatch[1].trim()) {
        currentTake.textParts.push(textKeyMatch[1].trim());
      }
      continue;
    }

    // Check shorthand take header: e.g. `p1_naina_1 — naina (meera) — trailing off at the end`
    const shMatch = trimmed.match(SHORTHAND_HEADER_REGEX);
    if (shMatch) {
      flushTake();
      currentTake = {
        takeId: shMatch[1].trim(),
        character: shMatch[2].trim(),
        voiceHint: shMatch[3]?.trim(),
        direction: shMatch[4]?.trim(),
        textParts: [],
      };
      continue;
    }

    // Fallback plain `Speaker: dialogue` if no active take
    if (!currentTake) {
      const colonSpeaker = trimmed.match(/^([A-Za-z\u0900-\u097F][A-Za-z0-9_\s]{0,24})\s*:\s*(.+)$/);
      if (colonSpeaker) {
        const sp = registerSpeaker(colonSpeaker[1].trim());
        const takeId = `take_${String(parsedLines.length + 1).padStart(2, '0')}`;
        seenTakeIds.add(takeId);
        parsedLines.push({
          id: `line-${parsedLines.length + 1}-${takeId}`,
          type: 'dialogue',
          takeId,
          speakerKey: sp.id!,
          text: colonSpeaker[2].trim(),
        });
        continue;
      }
    }

    if (currentTake) {
      currentTake.textParts.push(trimmed);
    } else {
      const sp = registerSpeaker('Narrator');
      const takeId = `take_${String(parsedLines.length + 1).padStart(2, '0')}`;
      seenTakeIds.add(takeId);
      parsedLines.push({
        id: `line-${parsedLines.length + 1}-${takeId}`,
        type: 'dialogue',
        takeId,
        speakerKey: sp.id!,
        text: trimmed,
      });
    }
  }

  flushTake();

  const speakers = Array.from(speakerRegistry.values());
  const voiceProfiles: CharacterVoiceProfile[] = speakers.map((sp) => ({
    id: sp.voiceProfileId || `vp_${sp.id}_${sp.voiceId}`,
    characterName: sp.name,
    voiceId: sp.voiceId,
    baseVoice: sp.baseVoice,
    preferredProvider: sp.preferredProvider || 'auto',
    pitchRegister: sp.pitchRegister || 'balanced',
    speed: sp.speed || 1.0,
    defaultStyle: sp.style,
  }));

  const combinedSpeech = parsedLines
    .filter((l) => (l.type || 'dialogue') === 'dialogue')
    .map((l) => l.text)
    .join(' ');
  const detectedLanguage = detectScriptLanguage(combinedSpeech);

  const dialogueCount = parsedLines.filter((l) => (l.type || 'dialogue') === 'dialogue').length;
  const pauseCount = parsedLines.filter((l) => l.type === 'pause').length;
  const actionCount = parsedLines.filter((l) => l.type === 'action').length;

  if (dialogueCount === 0) {
    errors.push('No spoken dialogue takes were found in the pasted script.');
  }

  return {
    sceneId,
    mood,
    ambience,
    detectedLanguage,
    speakers,
    voiceProfiles,
    dialogueLines: parsedLines,
    dialogueCount,
    pauseCount,
    actionCount,
    warnings,
    errors,
    pacingReport: analyzeDialoguePacing(parsedLines, speakers),
  };
}
